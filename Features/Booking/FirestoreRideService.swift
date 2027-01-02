//
//  FirestoreRideService.swift
//  RydrPlayground
//
//  Firestore-backed standard ride dispatch service.
//

import Foundation
import StripePayments
import StripePaymentsUI
import UIKit
import CoreLocation
import FirebaseAuth
import FirebaseAppCheck
import FirebaseFirestore

final class FirestoreRideService: RideService, @unchecked Sendable {
    private var db: Firestore { RydrWorkspace.firestore }
    private var requestedStopName: String?
    private var requestedStopCoordinate: CLLocationCoordinate2D?

    func setRequestedStop(name: String?, coordinate: CLLocationCoordinate2D?) {
        requestedStopName = name
        requestedStopCoordinate = coordinate
    }

    private var activeMatchSessionId: String?
    private var activeQuoteFingerprints: [String: String] = [:]

    func favoriteDrivers(location: CLLocationCoordinate2D?, remove: String?) async throws -> [FavoriteDriver] {
        guard let user = RydrWorkspace.auth.currentUser,
              let raw = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let base = URL(string: raw), let url = URL(string: "/rides/favorites", relativeTo: base) else {
            throw RideDispatchError.notSignedIn
        }
        var body: [String: Any] = [:]
        if let location { body["location"] = ["lat": location.latitude, "lng": location.longitude] }
        if let remove { body["removeId"] = remove }
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(try await user.getIDToken())", forHTTPHeaderField: "Authorization")
        request.setValue(try await appCheckToken(), forHTTPHeaderField: "X-Firebase-AppCheck")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        struct Result: Decodable { let drivers: [FavoriteDriver] }
        return try JSONDecoder().decode(Result.self, from: data).drivers
    }

    func fetchNearbyDrivers(
        pickup: String,
        dropoff: String,
        rideType: String,
        near center: CLLocationCoordinate2D,
        pickupCoordinate: CLLocationCoordinate2D?,
        dropoffCoordinate: CLLocationCoordinate2D?,
        estimatedDistanceMiles: Double?,
        riderPreferences: RiderRidePreferences?,
        mode: RideBookingMode, excludedDriverIds: Set<String>, preferAvailable: Bool, favoriteID: String?
    ) async throws -> [Driver] {
        // A new search must never be able to reuse a previous driver's quote
        // or fingerprint if this request fails or returns no candidates.
        activeMatchSessionId = nil
        activeQuoteFingerprints = [:]

        guard try await rideTypeAvailableForBeta(rideType) else { return [] }

        let match = try await createBackendMatchSession(
            rideType: rideType,
            pickupCoordinate: pickupCoordinate ?? center,
            dropoffCoordinate: dropoffCoordinate,
            riderPreferences: riderPreferences,
            mode: mode, excludedDriverIds: excludedDriverIds, preferAvailable: preferAvailable, favoriteID: favoriteID
        )
        try Task.checkCancellation()
        activeMatchSessionId = match.sessionId
        activeQuoteFingerprints = match.quoteFingerprints
        return Array(match.drivers.prefix(3))
    }

    func requestRide(
        driverId: String,
        pickup: String,
        dropoff: String,
        rideType: String,
        pickupCoordinate: CLLocationCoordinate2D?,
        dropoffCoordinate: CLLocationCoordinate2D?,
        estimate: RideEstimate?,
        rydrBankCode: String?,
        paymentMethodId: String?,
        replacementForRideId: String?,
        riderPreferences: RiderRidePreferences?,
        riderVerified: Bool,
        favoriteOnly: Bool, candidateDriverIds _: [String]
    ) async throws -> String {
        guard let user = RydrWorkspace.auth.currentUser else {
            throw RideDispatchError.notSignedIn
        }
        guard let matchSessionId = activeMatchSessionId,
              let quoteFingerprint = activeQuoteFingerprints[driverId] else {
            throw NSError(
                domain: "RydrRideBackend",
                code: 409,
                userInfo: [NSLocalizedDescriptionKey: "Driver availability expired. Refresh nearby drivers and try again."]
            )
        }
        guard let rawBase = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let base = URL(string: rawBase),
              let url = URL(string: "/rides/request", relativeTo: base) else {
            throw URLError(.badURL)
        }

        let idempotencyKey = "match_\(matchSessionId)"
        var payload: [String: Any] = [
            "idempotencyKey": idempotencyKey,
            "matchSessionId": matchSessionId,
            "quoteFingerprint": quoteFingerprint,
            "selectedCandidateId": driverId,
            "favoriteOnly": favoriteOnly,
            "pickup": pickup,
            "dropoff": dropoff,
            "rideType": rideType,
            "source": "standardRydr"
        ]
        if let pickupCoordinate {
            payload["pickupCoordinate"] = [
                "lat": pickupCoordinate.latitude,
                "lng": pickupCoordinate.longitude
            ]
        }
        if let dropoffCoordinate {
            payload["dropoffCoordinate"] = [
                "lat": dropoffCoordinate.latitude,
                "lng": dropoffCoordinate.longitude
            ]
        }
        if let estimate {
            payload["displayEstimatedDistanceMiles"] = estimate.distanceMiles
            payload["displayEstimatedDurationMinutes"] = estimate.durationMinutes
        }
        if let paymentMethodId { payload["paymentMethodId"] = paymentMethodId }
        if let rydrBankCode, !rydrBankCode.isEmpty {
            payload["rydrBankCode"] = rydrBankCode
        }
        if let replacementForRideId, !replacementForRideId.isEmpty {
            payload["replacementForRideId"] = replacementForRideId
        }
        if let preferencePayload = riderPreferences?.rideRequestPayload {
            payload["ridePreferences"] = preferencePayload
        }

        let token = try await user.getIDToken()
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(try await appCheckToken(), forHTTPHeaderField: "X-Firebase-AppCheck")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        var (data, response) = try await URLSession.shared.data(for: request)
        if let error = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           error["error"] as? String == "authentication_required",
           let details = error["details"] as? [String: Any], let secret = details["clientSecret"] as? String {
            try await RidePaymentAuthentication.authenticate(clientSecret: secret)
            (data, response) = try await URLSession.shared.data(for: request)
        }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rideId = result["rideId"] as? String, !rideId.isEmpty else {
            let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw NSError(
                domain: "RydrRideBackend",
                code: (response as? HTTPURLResponse)?.statusCode ?? -1,
                userInfo: [NSLocalizedDescriptionKey: result?["error"] as? String ?? result?["message"] as? String ?? "Could not create the ride request.", "authorizationRideId": ((result?["details"] as? [String: Any])?["rideId"] as? String) ?? ""]
            )
        }
        // The backend consumes a match session after creating the request.
        // Drop the client copy as well so its cards cannot be reused.
        activeMatchSessionId = nil
        activeQuoteFingerprints = [:]
        return rideId
    }

    private struct BackendMatchSession {
        struct Rate {
            let minimumFare: Double
            let perMile: Double
            let perMinute: Double
            let usesSuggestedPricing: Bool
            let estimatedRiderTotalCents: Int
            let estimatedDriverPayoutCents: Int
        }

        let sessionId: String
        let quoteFingerprints: [String: String]
        let drivers: [Driver]
    }

    private func createBackendMatchSession(
        rideType: String,
        pickupCoordinate: CLLocationCoordinate2D,
        dropoffCoordinate: CLLocationCoordinate2D?,
        riderPreferences: RiderRidePreferences?,
        mode: RideBookingMode, excludedDriverIds: Set<String>, preferAvailable: Bool, favoriteID: String?
    ) async throws -> BackendMatchSession {
        guard let dropoffCoordinate else { throw RideRequestError.routeEstimateRequired }
        guard let user = RydrWorkspace.auth.currentUser else { throw RideDispatchError.notSignedIn }
        guard let rawBase = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let base = URL(string: rawBase),
              let url = URL(string: "/rides/match-session", relativeTo: base) else { throw URLError(.badURL) }
        var body: [String: Any] = [
            "rideType": rideType,
            "pickupCoordinate": ["lat": pickupCoordinate.latitude, "lng": pickupCoordinate.longitude],
            "dropoffCoordinate": ["lat": dropoffCoordinate.latitude, "lng": dropoffCoordinate.longitude]
        ]
        body["matchMode"] = mode.rawValue
        if mode == .quick {
            body["excludedDriverIds"] = Array(excludedDriverIds)
            body["preferAvailable"] = preferAvailable
            if let favoriteID { body["favoriteDriverId"] = favoriteID }
        }
        if let stop = requestedStopCoordinate {
            body["stopCoordinate"] = ["lat": stop.latitude, "lng": stop.longitude]
            body["stop"] = requestedStopName
        }
        if let preferences = riderPreferences?.rideRequestPayload { body["riderPreferences"] = preferences }
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(try await user.getIDToken())", forHTTPHeaderField: "Authorization")
        request.setValue(try await appCheckToken(), forHTTPHeaderField: "X-Firebase-AppCheck")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let sessionId = payload["matchSessionId"] as? String,
              let candidates = payload["candidates"] as? [[String: Any]] else {
            throw NSError(
                domain: "RydrRideBackend",
                code: (response as? HTTPURLResponse)?.statusCode ?? -1,
                userInfo: [NSLocalizedDescriptionKey: payload["error"] as? String ?? "Could not validate nearby drivers."]
            )
        }
        if mode == .quick {
            guard payload["matchMode"] as? String == "quick", candidates.count == 1,
                  let id = candidates.first?["driverId"] as? String, !excludedDriverIds.contains(id) else {
                throw RideRequestError.noDriversAvailable
            }
        }
        let fingerprints = Dictionary(uniqueKeysWithValues: candidates.compactMap { candidate -> (String, String)? in
            guard let driverId = candidate["driverId"] as? String,
                  let fingerprint = candidate["quoteFingerprint"] as? String else { return nil }
            return (driverId, fingerprint)
        })
        let rates = Dictionary(uniqueKeysWithValues: candidates.compactMap { candidate -> (String, BackendMatchSession.Rate)? in
            guard let driverId = candidate["driverId"] as? String,
                  let rawRate = candidate["rates"] as? [String: Any],
                  let minimumFareCents = Self.doubleValue(rawRate["minimumFareCents"]),
                  let perMileCents = Self.doubleValue(rawRate["perMileCents"]),
                  let perMinuteCents = Self.doubleValue(rawRate["perMinuteCents"]),
                  let estimatedRiderTotalCents = Self.intValue(candidate["estimatedRiderTotalCents"]),
                  let estimatedDriverPayoutCents = Self.intValue(candidate["estimatedDriverPayoutCents"]) else { return nil }
            return (driverId, BackendMatchSession.Rate(
                minimumFare: minimumFareCents / 100,
                perMile: perMileCents / 100,
                perMinute: perMinuteCents / 100,
                usesSuggestedPricing: rawRate["usesSuggestedPricing"] as? Bool ?? false,
                estimatedRiderTotalCents: estimatedRiderTotalCents,
                estimatedDriverPayoutCents: estimatedDriverPayoutCents
            ))
        })
        let drivers = candidates.compactMap { candidate -> Driver? in
            guard let driverId = candidate["driverId"] as? String else { return nil }
            return displayDriver(from: candidate, backendRate: rates[driverId])
        }
        return BackendMatchSession(
            sessionId: sessionId,
            quoteFingerprints: fingerprints,
            drivers: drivers
        )
    }

    private func appCheckToken() async throws -> String {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
            AppCheck.appCheck().token(forcingRefresh: false) { token, error in
                if let error { continuation.resume(throwing: error) }
                else if let token { continuation.resume(returning: token.token) }
                else { continuation.resume(throwing: URLError(.userAuthenticationRequired)) }
            }
        }
    }

    func awaitDriverDecision(rideId: String) async throws -> DriverDecision {
        let stream = AsyncThrowingStream<DriverDecision, Error> { continuation in
            let listener = db.collection("rideRequests").document(rideId)
                .addSnapshotListener { snapshot, error in
                    if let error {
                        continuation.finish(throwing: error)
                        return
                    }

                    let data = snapshot?.data() ?? [:]
                    let status = (data["status"] as? String ?? "").lowercased()
                    switch status {
                    case "accepted":
                        continuation.yield(.accepted(driverId: data["driverId"] as? String))
                        continuation.finish()
                    case "cancelled", "ridercancelled", "admincancelled":
                        continuation.yield(.cancelled)
                        continuation.finish()
                    case "declined", "drivercancelled", "nodriversavailable":
                        continuation.yield(.declined)
                        continuation.finish()
                    default:
                        break
                    }
                }

            continuation.onTermination = { _ in
                listener.remove()
            }
        }

        for try await decision in stream {
            return decision
        }
        throw CancellationError()
    }

    func refreshRideDispatch(rideId: String) async throws -> RideDispatchRefresh {
        guard let user = RydrWorkspace.auth.currentUser else { throw RideDispatchError.notSignedIn }
        guard let rawBase = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let base = URL(string: rawBase),
              let url = URL(string: "/rides/\(rideId)/dispatch/refresh", relativeTo: base) else {
            throw URLError(.badURL)
        }
        let token = try await user.getIDToken()
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["requestId": UUID().uuidString])
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let payload = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw NSError(
                domain: "RydrRideBackend",
                code: (response as? HTTPURLResponse)?.statusCode ?? -1,
                userInfo: [NSLocalizedDescriptionKey: payload?["error"] as? String ?? "Dispatch refresh failed."]
            )
        }
        return RideDispatchRefresh(
            status: payload["status"] as? String ?? "pending",
            dispatchStatus: payload["dispatchStatus"] as? String,
            driverId: payload["driverId"] as? String
        )
    }

    func driverLocationStream(rideId: String) -> AsyncStream<CLLocationCoordinate2D> {
        AsyncStream { continuation in
            let listener = db.collection("rides").document(rideId)
                .addSnapshotListener { snapshot, _ in
                    guard let data = snapshot?.data(),
                          let location = data["driverLocation"] as? [String: Any],
                          let lat = location["lat"] as? CLLocationDegrees,
                          let lng = location["lng"] as? CLLocationDegrees else {
                        return
                    }
                    continuation.yield(CLLocationCoordinate2D(latitude: lat, longitude: lng))
                }

            continuation.onTermination = { _ in
                listener.remove()
            }
        }
    }

    func rideLifecycleStream(rideId: String) -> AsyncThrowingStream<RideLifecycleSnapshot, Error> {
        AsyncThrowingStream { continuation in
            let listener = db.collection("rides").document(rideId)
                .addSnapshotListener { snapshot, error in
                    if let error {
                        continuation.finish(throwing: error)
                        return
                    }

                    guard let data = snapshot?.data() else { return }
                    let rawStatus = data["status"] as? String
                    let snapshot = RideLifecycleSnapshot(
                        status: Self.rideStatus(from: rawStatus),
                        rawStatus: rawStatus,
                        canRematch: data["rideStartedAt"] == nil && data["startedAt"] == nil
                            && data["cancellationPolicy"] as? String != "rider_no_show",
                        driverCoordinate: Self.coordinate(from: data["driverLocation"]),
                        pickupCoordinate: Self.coordinate(from: data["pickupCoordinate"]) ?? Self.coordinate(from: data["pickupGeoPoint"]),
                        dropoffCoordinate: Self.coordinate(from: data["dropoffCoordinate"]) ?? Self.coordinate(from: data["dropoffGeoPoint"]),
                        pickupWaitStartedAt: Self.date(from: data["pickupWaitStartedAt"] ?? data["arrivedAtPickupAt"]),
                        pickupComplimentaryWaitSeconds: Self.intValue(data["pickupComplimentaryWaitSeconds"]),
                        financialOutcome: Self.financialOutcome(from: data),
                        backendDistanceMiles: Self.doubleValue(data["backendDistanceMiles"]),
                        backendDurationMinutes: Self.doubleValue(data["backendDurationMinutes"]),
                        proratedCancellationChargeCents: Self.intValue(data["proratedCancellationChargeCents"]),
                        proratedCancellationDistanceMiles: Self.doubleValue(data["proratedCancellationDistanceMiles"]),
                        queueDelayed: data["queueDelayed"] as? Bool ?? false,
                        queueReleased: data["queueReleased"] as? Bool ?? false,
                        queued: data["driverQueueStatus"] as? String == "queued",
                        queueSeconds: (data["queueEstimate"] as? [String: Any]).flatMap { Self.intValue($0["durationSeconds"]) },
                        promotedSeconds: (data["pickupEstimate"] as? [String: Any]).flatMap { Self.intValue($0["durationSeconds"]) },
                        stopChange: (data["stopChange"] as? [String: Any]).flatMap { change in
                            let fields = change.filter { $0.key != "decidedAt" }
                            guard let json = try? JSONSerialization.data(withJSONObject: fields) else { return nil }
                            return try? JSONDecoder().decode(RideStopChange.self, from: json)
                        },
                        stopCoordinate: Self.coordinate(from: data["stopCoordinate"] ?? data["stopGeoPoint"])
                    )
                    continuation.yield(snapshot)

                    if snapshot.status == .completed || snapshot.status == .cancelled {
                        continuation.finish()
                    }
                }

            continuation.onTermination = { _ in
                listener.remove()
            }
        }
    }

    func resumeAuthorization(rideId: String) async throws {
        guard let user = RydrWorkspace.auth.currentUser,
              let base = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let url = URL(string: "\(base)/rides/\(rideId)/authorization/resume") else { throw URLError(.badURL) }
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("Bearer \(try await user.getIDToken())", forHTTPHeaderField: "Authorization")
        request.setValue(try await appCheckToken(), forHTTPHeaderField: "X-Firebase-AppCheck")
        var (data, response) = try await URLSession.shared.data(for: request)
        if let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           body["error"] as? String == "authentication_required",
           let details = body["details"] as? [String: Any], let secret = details["clientSecret"] as? String {
            try await RidePaymentAuthentication.authenticate(clientSecret: secret)
            (data, response) = try await URLSession.shared.data(for: request)
        }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw NSError(domain: "RidePayment", code: 402, userInfo: [NSLocalizedDescriptionKey: body?["error"] as? String ?? "Card authorization failed. Update your card and try again."])
        }
    }

    func recoverRide(rideId: String) async throws -> RideRecoverySnapshot {
        guard let riderId = RydrWorkspace.auth.currentUser?.uid else { throw RideDispatchError.notSignedIn }
        let rideSnapshot = try await db.collection("rides").document(rideId).getDocument()
        guard let ride = rideSnapshot.data(), ride["riderId"] as? String == riderId else {
            throw NSError(domain: "RydrRideRecovery", code: 404, userInfo: [NSLocalizedDescriptionKey: "The active ride could not be found."])
        }
        guard let status = Self.rideStatus(from: ride["status"] as? String),
              status != .completed, status != .cancelled else {
            throw NSError(domain: "RydrRideRecovery", code: 409, userInfo: [NSLocalizedDescriptionKey: "This ride is no longer active."])
        }
        guard let driverId = ride["driverId"] as? String,
              let pickup = nonEmptyString(ride["pickup"]),
              let dropoff = nonEmptyString(ride["dropoff"]),
              let rideType = nonEmptyString(ride["rideType"]),
              let pickupCoordinate = Self.coordinate(from: ride["pickupCoordinate"] ?? ride["pickupGeoPoint"]),
              let dropoffCoordinate = Self.coordinate(from: ride["dropoffCoordinate"] ?? ride["dropoffGeoPoint"]) else {
            throw NSError(domain: "RydrRideRecovery", code: 422, userInfo: [NSLocalizedDescriptionKey: "The active ride record is incomplete."])
        }

        let profile = try await db.collection("publicDriverProfiles").document(driverId).getDocument().data() ?? [:]
        let queued = ride["driverQueueStatus"] as? String == "queued"
        let driverCoordinate = queued ? pickupCoordinate : Self.coordinate(from: ride["driverLocation"])
            ?? coordinate(from: profile)
            ?? pickupCoordinate
        let perMinute = Double(Self.intValue(ride["driverRatePerMinuteCents"]) ?? 0) / 100
        let perMile = Double(Self.intValue(ride["driverRatePerMileCents"]) ?? 0) / 100
        let minimumFare = Double(Self.intValue(ride["driverMinimumFareCents"]) ?? 0) / 100
        let fare = Double(Self.intValue(ride["estimatedRiderTotalCents"]) ?? 0) / 100
        let driver = Driver(
            id: driverId,
            name: driverName(from: profile),
            profileImage: nonEmptyString(profile["profilePhotoURL"]) ?? nonEmptyString(profile["profileImage"]),
            carImage: nonEmptyString(profile["vehicleImageURL"]) ?? nonEmptyString(profile["carImage"]),
            carMakeModel: vehicleName(from: profile),
            rating: Self.doubleValue(profile["rating"]) ?? 5,
            compliments: profile["compliments"] as? [String] ?? [],
            perMinute: perMinute,
            perMile: perMile,
            minimumFare: minimumFare,
            usesSuggestedPricing: ride["driverUsesSuggestedPricing"] as? Bool ?? false,
            coordinate: driverCoordinate,
            score: 100,
            ratingCount: Self.intValue(profile["ratingCount"]) ?? 0,
            completedRideCount: Self.intValue(profile["completedRideCount"] ?? profile["lifetimeRideCount"]),
            acceptanceRate: Self.intValue(profile["acceptanceRate"]),
            gender: driverGender(from: profile),
            quotedRiderTotalCents: Self.intValue(ride["estimatedRiderTotalCents"]),
            quotedDriverPayoutCents: Self.intValue(ride["estimatedDriverPayoutCents"]),
            pickupDurationSeconds: (ride["queueEstimate"] as? [String: Any]).flatMap { Self.doubleValue($0["durationSeconds"]) },
            finishingRide: queued
        )
        return RideRecoverySnapshot(
            rideId: rideId,
            pickup: pickup,
            dropoff: dropoff,
            rideType: rideType,
            estimate: RideEstimate(
                distanceMiles: Self.doubleValue(ride["backendDistanceMiles"]) ?? 0,
                durationMinutes: Self.doubleValue(ride["backendDurationMinutes"]) ?? 0
            ),
            driver: driver,
            status: status,
            startedAt: Self.date(from: ride["acceptedAt"] ?? ride["createdAt"]) ?? Date(),
            fare: fare,
            pickupCoordinate: pickupCoordinate,
            dropoffCoordinate: dropoffCoordinate,
            driverCoordinate: driverCoordinate,
            waitChargePerMinute: perMinute,
            bookingMode: ride["matchMode"] as? String == "quick" ? .quick : .manual,
            favoriteOnly: ride["favoriteOnly"] as? Bool ?? false
        )
    }

    func cancelRide(rideId: String, mode: RideCancellationMode) async throws -> BackendRideFinancialOutcome? {
        let reason = mode == .findAnotherDriver ? "Rider cancelled to find another driver" : "Rider cancelled"
        return try await sendRideTransition(rideId: rideId, action: "rider_cancel", reason: reason)
    }

    func cancelMidRide(rideId: String) async throws -> BackendRideFinancialOutcome {
        guard let outcome = try await sendRideTransition(
            rideId: rideId,
            action: "rider_cancel",
            reason: "Rider cancelled mid-ride"
        ) else {
            throw NSError(
                domain: "RydrRideBackend",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "The backend did not return a finalized cancellation fare."]
            )
        }
        return outcome
    }

    func quoteStop(rideId: String, name: String, coordinate: CLLocationCoordinate2D) async throws -> RideStopChange {
        let data = try await sendRideCommand(rideId: rideId, path: "stops/quote", body: [
            "name": name, "coordinate": ["latitude": coordinate.latitude, "longitude": coordinate.longitude]
        ])
        return try JSONDecoder().decode(RideStopChange.self, from: data)
    }

    func requestStop(rideId: String, quoteId: String) async throws -> RideStopChange {
        let data = try await sendRideCommand(rideId: rideId, path: "stops/request", body: ["quoteId": quoteId])
        return try JSONDecoder().decode(RideStopChange.self, from: data)
    }

    private func sendRideTransition(rideId: String, action: String, reason: String) async throws -> BackendRideFinancialOutcome? {
        let data = try await sendRideCommand(rideId: rideId, path: "transition", body: ["action": action, "reason": reason, "requestId": UUID().uuidString])
        return try JSONDecoder().decode(RideTransitionPayload.self, from: data).outcome
    }

    private func sendRideCommand(rideId: String, path: String, body: [String: Any]) async throws -> Data {
        guard let user = RydrWorkspace.auth.currentUser else { throw RideDispatchError.notSignedIn }
        guard let rawBase = Bundle.main.object(forInfoDictionaryKey: "RYDR_BACKEND_BASE_URL") as? String,
              let base = URL(string: rawBase),
              let url = URL(string: "/rides/\(rideId)/\(path)", relativeTo: base) else { throw URLError(.badURL) }
        let token = try await user.getIDToken()
        var request = RydrWorkspace.urlRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(try await appCheckToken(), forHTTPHeaderField: "X-Firebase-AppCheck")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw NSError(domain: "RydrRideBackend", code: (response as? HTTPURLResponse)?.statusCode ?? -1, userInfo: [NSLocalizedDescriptionKey: payload?["error"] as? String ?? "The ride could not be updated."])
        }
        return data
    }

    private struct RideTransitionPayload: Decodable {
        let outcome: BackendRideFinancialOutcome?
    }

    private func displayDriver(
        from candidate: [String: Any],
        backendRate: BackendMatchSession.Rate?
    ) -> Driver? {
        guard let driverId = candidate["driverId"] as? String,
              let data = candidate["driver"] as? [String: Any] else { return nil }
        guard let coordinate = coordinate(from: data), let rate = backendRate else { return nil }
        let rating = Self.doubleValue(data["rating"]) ?? 5.0
        return Driver(
            id: driverId,
            name: driverName(from: data),
            profileImage: nonEmptyString(data["profilePhotoURL"]) ?? nonEmptyString(data["profileImage"]),
            // This is the generic catalog image selected from the verified VIN,
            // not a photograph of the driver's personal vehicle.
            carImage: nonEmptyString(data["vehicleImageURL"]) ?? nonEmptyString(data["carImage"]),
            carMakeModel: vehicleName(from: data),
            rating: rating,
            compliments: data["compliments"] as? [String] ?? [],
            perMinute: rate.perMinute,
            perMile: rate.perMile,
            minimumFare: rate.minimumFare,
            usesSuggestedPricing: rate.usesSuggestedPricing,
            coordinate: coordinate,
            score: max(1, min(100, Self.intValue(candidate["matchScore"]) ?? 1)),
            ratingCount: Self.intValue(data["ratingCount"]) ?? 0,
            completedRideCount: Self.intValue(data["completedRideCount"] ?? data["lifetimeRideCount"]),
            acceptanceRate: Self.intValue(data["acceptanceRate"]),
            gender: driverGender(from: data),
            quotedRiderTotalCents: rate.estimatedRiderTotalCents,
            quotedDriverPayoutCents: rate.estimatedDriverPayoutCents,
            pickupDurationSeconds: (candidate["pickupEstimate"] as? [String: Any]).flatMap { Self.doubleValue($0["durationSeconds"]) },
            pickupDistanceMiles: (candidate["pickupEstimate"] as? [String: Any]).flatMap { Self.doubleValue($0["distanceMiles"]) },
            pickupEstimateAt: (candidate["pickupEstimate"] as? [String: Any]).flatMap { Self.doubleValue($0["calculatedAtMillis"]) }.map { Date(timeIntervalSince1970: $0 / 1000) },
            finishingRide: candidate["finishingRide"] as? Bool ?? false
        )
    }

    private static func rideStatus(from rawStatus: String?) -> Ride.Status? {
        switch rawStatus?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "accepted", "enRouteToPickup", "navigatingToPickup":
            return .enRouteToPickup
        case "arrived", "arrivedAtPickup", "waitingForRider":
            return .waitingForRider
        case "inProgress", "navigatingToStop", "arrivedAtStop", "waitingAtStop", "navigatingToDropoff":
            return .enRouteToDropoff
        case "completed":
            return .completed
        case "cancelled", "riderCancelled", "driverCancelled", "adminCancelled":
            return .cancelled
        default:
            return nil
        }
    }

    private static func coordinate(from raw: Any?) -> CLLocationCoordinate2D? {
        if let geoPoint = raw as? GeoPoint {
            return CLLocationCoordinate2D(latitude: geoPoint.latitude, longitude: geoPoint.longitude)
        }
        guard let data = raw as? [String: Any] else { return nil }
        let lat = number(data["lat"] ?? data["latitude"])
        let lng = number(data["lng"] ?? data["longitude"])
        guard let lat, let lng else { return nil }
        return CLLocationCoordinate2D(latitude: lat, longitude: lng)
    }

    private static func date(from raw: Any?) -> Date? {
        if let timestamp = raw as? Timestamp { return timestamp.dateValue() }
        if let date = raw as? Date { return date }
        return nil
    }

    private static func financialOutcome(from data: [String: Any]) -> BackendRideFinancialOutcome? {
        guard data["financialOutcomeStatus"] as? String == "finalized",
              let finalRiderChargeCents = intValue(data["finalRiderChargeCents"]),
              let driverPayoutCents = intValue(data["driverPayoutCents"]),
              let platformShareCents = intValue(data["platformShareCents"]) else {
            return nil
        }

        return BackendRideFinancialOutcome(
            pricingVersion: data["pricingVersion"] as? String,
            outcomeType: data["outcomeType"] as? String,
            currency: data["currency"] as? String ?? "usd",
            distanceChargeCents: intValue(data["distanceChargeCents"]) ?? 0,
            timeChargeCents: intValue(data["timeChargeCents"]) ?? 0,
            minimumFareAdjustmentCents: intValue(data["minimumFareAdjustmentCents"]) ?? 0,
            rideSubtotalCents: intValue(data["rideSubtotalCents"]) ?? 0,
            bookingFeeCents: intValue(data["bookingFeeCents"]) ?? 0,
            waitChargeCents: intValue(data["waitChargeCents"]) ?? 0,
            cancellationFeeCents: intValue(data["cancellationFeeCents"]) ?? 0,
            grossChargeCents: intValue(data["grossChargeCents"]) ?? finalRiderChargeCents,
            promotionDiscountCents: intValue(data["promotionDiscountCents"]) ?? 0,
            finalRiderChargeCents: finalRiderChargeCents,
            driverPayoutCents: driverPayoutCents,
            platformShareCents: platformShareCents,
            calculationInputs: nil
        )
    }

    private static func number(_ raw: Any?) -> CLLocationDegrees? {
        if let value = raw as? CLLocationDegrees { return value }
        if let value = raw as? NSNumber { return value.doubleValue }
        if let value = raw as? String { return Double(value) }
        return nil
    }

    private func nonEmptyString(_ raw: Any?) -> String? {
        guard let value = raw as? String else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func intValue(_ raw: Any?) -> Int? {
        if let value = raw as? Int { return value }
        if let value = raw as? NSNumber { return value.intValue }
        if let value = raw as? Double { return Int(value) }
        if let value = raw as? String { return Int(value) }
        return nil
    }

    private func coordinate(from data: [String: Any]) -> CLLocationCoordinate2D? {
        if let point = data["geoPoint"] as? GeoPoint {
            return CLLocationCoordinate2D(latitude: point.latitude, longitude: point.longitude)
        }
        if let location = data["approximateLocation"] as? [String: Any],
           let lat = location["lat"] as? CLLocationDegrees,
           let lng = location["lng"] as? CLLocationDegrees {
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        if let location = data["location"] as? [String: Any],
           let lat = location["lat"] as? CLLocationDegrees,
           let lng = location["lng"] as? CLLocationDegrees {
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        if let lat = data["lat"] as? CLLocationDegrees,
           let lng = data["lng"] as? CLLocationDegrees {
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        return nil
    }

    private func driverName(from data: [String: Any]) -> String {
        if let displayName = data["displayName"] as? String, !displayName.isEmpty {
            return firstNameOnly(displayName)
        }
        let first = (data["firstName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !first.isEmpty { return firstNameOnly(first) }
        let name = data["name"] as? String ?? ""
        return name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Rydr Driver" : firstNameOnly(name)
    }

    private func firstNameOnly(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Rydr Driver" }
        return trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? trimmed
    }

    private func vehicleName(from data: [String: Any]) -> String {
        if let summary = data["vehicleSummary"] as? String, !summary.isEmpty {
            return summary
        }
        if let car = data["carMakeModel"] as? String, !car.isEmpty {
            return car
        }
        guard let vehicle = data["vehicle"] as? [String: Any] else {
            return "Verified Rydr vehicle"
        }
        let year = vehicle["year"] as? String ?? ""
        let make = vehicle["make"] as? String ?? ""
        let model = vehicle["model"] as? String ?? ""
        let combined = "\(year) \(make) \(model)".trimmingCharacters(in: .whitespacesAndNewlines)
        return combined.isEmpty ? "Verified Rydr vehicle" : combined
    }

    private func driverGender(from data: [String: Any]) -> String? {
        let raw = data["gender"] as? String
            ?? data["driverGender"] as? String
            ?? data["genderIdentity"] as? String
        let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == "male" { return "Male" }
        if normalized == "female" { return "Female" }
        return nil
    }

    private func rideTypeAvailableForBeta(_ rideType: String) async throws -> Bool {
        guard canonicalRideType(rideType) == "executive" else { return true }
        let snap = try await db.collection("platformConfig").document("rydrExecutive").getDocument()
        return snap.data()?["enabled"] as? Bool == true
    }

    private func canonicalRideType(_ rideType: String) -> String {
        let key = rideType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key == "rydr" || key == "rydr go" { return "go" }
        if key == "rydr eco" { return "eco" }
        if key == "rydr xl" { return "xl" }
        if key.hasPrefix("rydr prestine") || key.hasPrefix("rydr pristine") { return "prestine" }
        if key.hasPrefix("rydr executive") { return "executive" }
        return key
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let double = value as? Double { return double }
        if let int = value as? Int { return Double(int) }
        if let number = value as? NSNumber { return number.doubleValue }
        return nil
    }
}

private enum RideDispatchError: LocalizedError {
    case notSignedIn

    var errorDescription: String? {
        switch self {
        case .notSignedIn:
            return "Sign in before requesting a ride."
        }
    }
}

@MainActor
final class RidePaymentAuthentication: NSObject, @preconcurrency STPAuthenticationContext {
    func authenticationPresentingViewController() -> UIViewController {
        var controller = UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
        while let presented = controller?.presentedViewController { controller = presented }
        return controller ?? UIViewController()
    }
    static func authenticate(clientSecret: String) async throws {
        await RydrStripeBackendConfig.configureStripePublishableKeyIfNeeded()
        guard RydrStripeBackendConfig.hasConfiguredPublishableKey else { throw URLError(.cannotConnectToHost) }
        let context = RidePaymentAuthentication()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            STPPaymentHandler.shared().handleNextAction(forPayment: clientSecret, with: context, returnURL: nil) { status, _, error in
                _ = context
                if status == .succeeded { continuation.resume() }
                else { continuation.resume(throwing: error ?? NSError(domain: "RidePayment", code: 402, userInfo: [NSLocalizedDescriptionKey: "Card authentication was not completed."])) }
            }
        }
    }
}
