//
//  DriverDashboardVM.swift
//  Rydr Driver
//
//  Driver dashboard for online presence, standard ride requests, and active ride state.
//

import SwiftUI
import Combine
import MapKit
import CoreLocation
import PhotosUI
import AVFoundation
#if canImport(_MapKit_SwiftUI)
import _MapKit_SwiftUI
#endif
import FirebaseAuth
import FirebaseFirestore
import FirebaseStorage

// MARK: - ViewModel

final class DriverDashboardVM: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published var stopRequestsAfterRide = false
    @Published var isUpdatingRequestPreference = false
    @Published var isOnline: Bool = false
    @Published var showMenu: Bool = false
    var earningsToday: Decimal { earningsSummary.todayEarnings }
    private var earningsDay: Date?
    private var earningsRequestID = UUID()
    // Real Earnings Hub data, computed from completed `rides` / `rideRequests`
    // documents via DriverEarningsService — replaces all previously hardcoded
    // weekly/monthly/acceptance/completion/recent-trip values.
    @Published var earningsSummary: DriverEarningsSummary = .empty
    @Published var isLoadingEarningsSummary: Bool = false
    @Published var mapRegion: MKCoordinateRegion = DriverMapDefaults.pilotRegion
    @Published var lastLocation: CLLocation? = DriverMapDefaults.pilotLocation
    @Published private(set) var hasReceivedDriverLocation = false
    @Published var locationPermissionDenied: Bool = false
    @Published var canGoOnline: Bool = false
    @Published var complianceHoldReason: String?
    @Published var drivingAccessNotice: DriverDrivingAccess?
    @Published var checkingDrivingAccess = false
    @Published var selectedRideTypes: Set<String> = []
    @Published var eligibleRideTypes: [String] = ["Rydr Go"]
    @Published var tierRates: [String: DriverRateSetting] = [:]
    @Published var hasSavedRateSettings: Bool = false
    @Published var isSearchingForRides: Bool = false
    @Published var pendingRequests: [DriverRideRequest] = []
    @Published var respondingRequestIDs: Set<String> = []
    @Published var requestErrors: [String: String] = [:]
    private var lastLocationPresenceAt: Date?
    @Published var autoAcceptQueuedRides: Bool = false {
        didSet {
            UserDefaults.standard.set(autoAcceptQueuedRides, forKey: autoAcceptQueuedRidesKey)
            publishAutoAcceptPreference()
            if autoAcceptQueuedRides {
                autoAcceptPendingQueuedRequestsIfNeeded()
            }
        }
    }
    @Published var mapRideRequestBlips: [DriverRideRadarBlip] = []
    @Published var scheduledMapOpportunities: [DriverScheduledMapOpportunity] = []
    @Published var selectedScheduledMapOpportunity: DriverScheduledMapOpportunity?
    @Published var respondingScheduledRideIDs: Set<String> = []
    @Published var demandSnapshot = DriverDemandSnapshot()
    @Published var demandByRideType: [String: DriverDemandLevel] = [:]
    @Published var suggestedRatesByRideType: [String: DriverRateSetting] = [:]
    @Published var rideFilterPreferences = DriverRideFilterPreferences()
    @Published var driverDisplayName: String = "Rydr Driver"
    @Published var driverRating: Double = 5.0
    @Published var driverRatingCount: Int = 0
    @Published var queuedRideIds: [String] = []
    @Published var activeRide: DriverActiveRide?
    @Published var activeRideActionError: String?
    @Published var isUpdatingActiveRide: Bool = false
    @Published private(set) var completedRideForRating: DriverActiveRide?
    @Published private(set) var advancingQueue = false
    @Published private(set) var ratingSaving = false
    @Published private(set) var ratingError: String?
    private var ratingListener: ListenerRegistration?
    private var resolvedRatingID: String?
    private var completingRideID: String?
    @Published var statusMessage: String = "Ready to receive standard Rydr requests."
    @Published var profilePhotoURL: String?
    @Published var pendingProfilePhotoURL: String?
    // Vehicle Library System — generic factory-style vehicle image info, kept
    // in sync from drivers/{uid}.vehicle so it can be republished onto
    // publicDriverProfiles/{uid} for the rider app to display. Never a photo
    // of the driver's actual vehicle.
    @Published var savedVehicles: [SavedDriverVehicle] = []
    @Published var currentVehicleVin: String?
    @Published var vehicleImageURL: String?
    @Published var vehicleColor: String?
    @Published var vehicleSummaryText: String?
    @Published var vehicleDetailText: String?
    @Published var vehiclePlateText: String?
    @Published var insuranceStatus: String = "missing"
    @Published var registrationStatus: String = "missing"
    @Published var profilePhotoReviewStatus: String = "approved"
    @Published var isUploadingProfilePhoto: Bool = false
    @Published var profilePhotoMessage: String?
    @Published var accountDeletionMessage: String?
    @Published var isRequestingAccountDeletion: Bool = false
    @Published var driverNotifications: [DriverNotificationItem] = []
    @Published var publicProfileErrorMessage: String?
    @Published var isLoadingPublicProfile = false
    var approvedProfilePhotoURL: URL? {
        guard profilePhotoReviewStatus == "approved", let urlString = profilePhotoURL else { return nil }
        return URL(string: urlString)
    }

    var isDriverVerified: Bool {
        canGoOnline
    }

    var isNewPhotoPending: Bool {
        profilePhotoReviewStatus == "pending" || isUploadingProfilePhoto
    }

    var riderFacingFirstName: String {
        driverDisplayName.components(separatedBy: " ").first ?? "Driver"
    }

    var isNewDriver: Bool {
        driverRatingCount == 0
    }

    var approvedRideTypes: [String] {
        eligibleRideTypes
    }

    var vehicle: DriverVehicle? {
        guard let summary = vehicleSummaryText, !summary.isEmpty else { return nil }
        return DriverVehicle(
            libraryImageURL: vehicleImageURL.flatMap(URL.init(string:)),
            summaryText: summary
        )
    }

    var compliments: [String] { [] }

    func fetchPublicProfile() {
        guard !isLoadingPublicProfile else { return }
        isLoadingPublicProfile = true
        publicProfileErrorMessage = nil

        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            publicProfileErrorMessage = "Sign in to view your public profile."
            isLoadingPublicProfile = false
            return
        }

        db.collection("drivers").document(uid).getDocument { [weak self] snapshot, error in
            guard let self else { return }
            if let error {
                self.publicProfileErrorMessage = "Could not load profile: \(error.localizedDescription)"
            } else if let data = snapshot?.data() {
                self.applyProfileData(data)
            } else {
                self.publicProfileErrorMessage = "Profile not found."
            }
            self.isLoadingPublicProfile = false
        }
    }

    func fetchPublicProfileIfNeeded() {
        guard driverDisplayName == "Rydr Driver" else { return }
        fetchPublicProfile()
    }

    private func applyProfileData(_ data: [String: Any]) {
        if let rating = Self.doubleValue(data["driverRating"] ?? data["rating"] ?? data["averageRating"]) {
            driverRating = rating
        }
        if let count = data["ratingCount"] as? Int {
            driverRatingCount = count
        }
        if let displayName = data["displayName"] as? String, !displayName.isEmpty {
            driverDisplayName = displayName
        } else {
            let first = data["firstName"] as? String ?? ""
            let last = data["lastName"] as? String ?? ""
            driverDisplayName = [first, last].filter { !$0.isEmpty }.joined(separator: " ")
        }
        if let photoURL = data["profilePhotoURL"] as? String {
            profilePhotoURL = photoURL
        }
        if let pendingURL = data["pendingProfilePhotoURL"] as? String {
            pendingProfilePhotoURL = pendingURL
        }
        if let reviewStatus = data["profilePhotoReviewStatus"] as? String {
            profilePhotoReviewStatus = reviewStatus
        }
        if let vehicle = data["vehicle"] as? [String: Any] {
            let make = vehicle["make"] as? String ?? ""
            let model = vehicle["model"] as? String ?? ""
            let color = vehicle["color"] as? String ?? ""
            let year = Self.vehicleYearString(vehicle["year"])
            vehicleSummaryText = "\(color) \(year) \(make) \(model)".trimmingCharacters(in: .whitespaces)
            vehicleColor = color
            vehicleImageURL = vehicle["imageURL"] as? String
            vehiclePlateText = vehicle["licensePlate"] as? String
        }
    }
    
    var errorMessage: String? {
        publicProfileErrorMessage
    }
    @Published var unreadNotificationCount: Int = 0
    @Published var notificationErrorMessage: String?
    static let availableRideTypes = RydrRideTierCatalog.orderedRideTypes
    var hasPremiumRideEligibility: Bool {
        let premiumTypes = Set(["xl", "prestine", "executive"])
        return eligibleRideTypes
            .map(RydrRideTierCatalog.canonicalRideType)
            .contains { premiumTypes.contains($0) }
    }

    var isReadyToGoOnline: Bool {
        canGoOnline && hasSavedRateSettings && !selectedRideTypes.isEmpty && hasReceivedDriverLocation
    }

    var goOnlineBlockReason: String? {
        if !canGoOnline { return complianceHoldReason ?? "Driver approval is still pending." }
        if !hasSavedRateSettings { return "Save your rate before going online." }
        if selectedRideTypes.isEmpty { return "Select at least one approved ride type." }
        if locationPermissionDenied { return "Allow location access before going online." }
        if !hasReceivedDriverLocation { return "Waiting for your current location." }
        return nil
    }

    var notificationBadgeText: String {
        unreadNotificationCount > 99 ? "99+" : "\(unreadNotificationCount)"
    }

    var pickupEstimateOriginCoordinate: CLLocationCoordinate2D? {
        hasReceivedDriverLocation ? lastLocation?.coordinate : nil
    }

    private let locationManager = CLLocationManager()
    private var locationTimer: Timer?
    private var db: Firestore { RydrWorkspace.firestore }
    private var driverListener: ListenerRegistration?
    private var requestListener: ListenerRegistration?
    private var mapRequestBlipListener: ListenerRegistration?
    private var scheduledMapOpportunityListener: ListenerRegistration?
    private var activeRideListener: ListenerRegistration?
    private var activeRideDocumentListener: ListenerRegistration?
    private var activeRideObservedID: String?
    private var activeRideRecoveryTimer: Timer?
    private var activeRideRecoveryInFlight = false
    private var rideObservation = DriverRideObservationPolicy()
    private var notificationListener: ListenerRegistration?
    private var safetyPenaltyNotificationListener: ListenerRegistration?
    private var appealNotificationListener: ListenerRegistration?
    private var systemNotifications: [DriverNotificationItem] = []
    private var localNotifications: [String: DriverNotificationItem] = [:]
    private var seenPendingRideRequestIDs = Set<String>()
    private var seenDemandNotificationBuckets = Set<String>()
    private var readLocalNotificationIDs: Set<String> = []
    private var dismissedLocalNotificationIDs: Set<String> = []
    private let readLocalNotificationIDsKey = "rydr.driver.notifications.readLocalNotificationIDs"
    private let dismissedLocalNotificationIDsKey = "rydr.driver.notifications.dismissedLocalNotificationIDs"
    private let autoAcceptQueuedRidesKey = "rydr.driver.settings.autoAcceptQueuedRides"
    private let cancellationSoundPlayer = DriverCancellationSoundPlayer()
    private var lastTripTelemetryAt: Date?
    private var lastTripTelemetryLocation: CLLocation?
    private var hasStartedDashboard = false
    #if DEBUG
    private var shouldUseAtlantaPilotLocationInSimulator: Bool {
        #if targetEnvironment(simulator)
        ProcessInfo.processInfo.environment["RYDR_USE_SIMULATOR_CORE_LOCATION"] != "1"
        #else
        false
        #endif
    }
    #endif

    override init() {
        super.init()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBest
        locationManager.distanceFilter = 10
        autoAcceptQueuedRides = UserDefaults.standard.bool(forKey: autoAcceptQueuedRidesKey)
    }

    deinit {
        driverListener?.remove()
        requestListener?.remove()
        mapRequestBlipListener?.remove()
        scheduledMapOpportunityListener?.remove()
        ratingListener?.remove()
        activeRideListener?.remove()
        activeRideDocumentListener?.remove()
        activeRideRecoveryTimer?.invalidate()
        notificationListener?.remove()
        safetyPenaltyNotificationListener?.remove()
        appealNotificationListener?.remove()
        locationTimer?.invalidate()
    }

    func startDashboard() {
        guard !hasStartedDashboard else { return }
        hasStartedDashboard = true
        loadReadLocalNotificationIDs()
        loadDismissedLocalNotificationIDs()
        #if DEBUG
        if shouldUseAtlantaPilotLocationInSimulator {
            applyAtlantaPilotLocation()
        }
        #endif
        requestLocationAuth()
        startObservingDriverEligibility()
        loadCachedRateCard()
        loadBackendRateCard()
        startMapRequestBlipListener()
        startScheduledMapOpportunityListener()
        observePendingRating()
        startActiveRideListener()
        startNotificationListeners()
        publishDriverProfile()
        // A fresh dashboard starts offline. Reconcile the backend immediately
        // so a stale presence lease cannot leave this driver visible to riders.
        updateDriverPresence(online: false)
    }

    func requestLocationAuth() {
        #if DEBUG
        if shouldUseAtlantaPilotLocationInSimulator {
            statusMessage = "Simulator using Atlanta pilot location."
            return
        }
        #endif
        switch locationManager.authorizationStatus {
        case .notDetermined:
            locationManager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse, .authorizedAlways:
            locationPermissionDenied = false
            locationManager.startUpdatingLocation()
        case .restricted, .denied:
            locationPermissionDenied = true
            statusMessage = "Location permission is required before you can receive nearby rides."
        @unknown default:
            break
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        #if DEBUG
        if shouldUseAtlantaPilotLocationInSimulator {
            applyAtlantaPilotLocation()
            return
        }
        #endif
        if manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways {
            locationPermissionDenied = false
            manager.startUpdatingLocation()
            statusMessage = "Location is enabled. Go online when you are ready."
        } else if manager.authorizationStatus == .denied || manager.authorizationStatus == .restricted {
            locationPermissionDenied = true
            statusMessage = "Location access is needed to receive and complete rides."
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        #if DEBUG
        if shouldUseAtlantaPilotLocationInSimulator {
            applyAtlantaPilotLocation()
            return
        }
        #endif
        guard NavigationRouteGeometry.usableLocation(loc, previous: hasReceivedDriverLocation ? lastLocation : nil) else { return }
        hasReceivedDriverLocation = true
        lastLocation = loc
        mapRegion.center = loc.coordinate

        guard isOnline else { return }
        // Local navigation receives every fix; presence keeps a bounded cadence.
        if lastLocationPresenceAt.map({ Date().timeIntervalSince($0) >= 3 }) ?? true {
            lastLocationPresenceAt = Date()
            updateDriverPresence(online: true)
        }
        updateActiveRideLocation(loc)
    }

    func toggleRideType(_ rideType: String) {
        guard eligibleRideTypes.contains(rideType) else {
            statusMessage = "\(rideType) requires vehicle eligibility or manual approval."
            return
        }
        if selectedRideTypes.contains(rideType), selectedRideTypes.count > 1 {
            selectedRideTypes.remove(rideType)
        } else {
            selectedRideTypes.insert(rideType)
        }
        startMapRequestBlipListener()
        if isOnline {
            updateDriverPresence(online: true)
        }
    }

    func rate(for rideType: String) -> DriverRateSetting {
        tierRates[rideType] ?? .empty
    }

    func demandLevel(for rideType: String) -> DriverDemandLevel {
        demandByRideType[RydrRideTierCatalog.canonicalRideType(rideType)] ?? .low
    }

    func suggestedRate(for rideType: String) -> DriverRateSetting? {
        suggestedRatesByRideType[RydrRideTierCatalog.canonicalRideType(rideType)]
    }

    func saveRate(
        rideType: String,
        minimumFare: Double,
        perMile: Double,
        perMinute: Double,
        useSuggestedPricing: Bool
    ) {
        guard !isOnline else {
            statusMessage = "Rates may only be adjusted while offline."
            return
        }
        let backendSuggestion = suggestedRate(for: rideType)
        if useSuggestedPricing, backendSuggestion == nil {
            statusMessage = "Suggested rates are still loading from the backend. Try again in a moment."
            return
        }
        var setting = useSuggestedPricing ? (backendSuggestion ?? .empty) : rate(for: rideType)
        if !useSuggestedPricing {
            setting.minimumFare = max(0, minimumFare)
            setting.perMile = max(0, perMile)
            setting.perMinute = max(0, perMinute)
        }
        setting.useSuggestedPricing = useSuggestedPricing
        tierRates[rideType] = setting
        hasSavedRateSettings = true
        statusMessage = "Saving \(rideType) rate…"
        let request = RydrBackendService.RateCardRequest(
            rideType: rideType,
            minimumFare: setting.minimumFare,
            perMile: setting.perMile,
            perMinute: setting.perMinute,
            useSuggestedPricing: setting.useSuggestedPricing
        )
        Task { [weak self] in
            do {
                let response = try await RydrBackendService.updateRateCard(request)
                await MainActor.run {
                    guard let self else { return }
                    // The backend response is the source of truth. Applying it
                    // immediately prevents a stale Firestore snapshot from
                    // making the card appear to jump back to older defaults.
                    self.tierRates[rideType] = DriverRateSetting(
                        minimumFare: response.rate.minimumFare,
                        perMile: response.rate.perMile,
                        perMinute: response.rate.perMinute,
                        useSuggestedPricing: response.rate.useSuggestedPricing
                    )
                    self.cacheCurrentRateCard()
                    self.hasSavedRateSettings = true
                    self.statusMessage = "\(rideType) rate saved. You can go online when ready."
                }
            } catch {
                await MainActor.run { self?.statusMessage = "Could not save rate: \(error.localizedDescription)" }
            }
        }
    }

    private func loadBackendRateCard() {
        Task { [weak self] in
            do {
                let response = try await RydrBackendService.loadRateCard()
                await MainActor.run {
                    guard let self else { return }
                    for rideType in DriverDashboardVM.availableRideTypes {
                        let key = RydrRideTierCatalog.canonicalRideType(rideType)
                        guard let rate = response.tierRates[key] else { continue }
                        self.tierRates[rideType] = DriverRateSetting(
                            minimumFare: rate.minimumFare,
                            perMile: rate.perMile,
                            perMinute: rate.perMinute,
                            useSuggestedPricing: rate.useSuggestedPricing
                        )
                    }
                    self.hasSavedRateSettings = !response.tierRates.isEmpty
                    self.cacheCurrentRateCard()
                }
            } catch {
                await MainActor.run {
                    self?.statusMessage = "Could not load your saved rate card: \(error.localizedDescription)"
                }
            }
        }
    }

    private var rateCardCacheKey: String? {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return nil }
        return "rydr.driver.rate-card.\(uid).v1"
    }

    private func loadCachedRateCard() {
        guard let rateCardCacheKey,
              let data = UserDefaults.standard.data(forKey: rateCardCacheKey),
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: [String: Any]] else { return }
        for rideType in DriverDashboardVM.availableRideTypes {
            let key = RydrRideTierCatalog.canonicalRideType(rideType)
            guard let rate = payload[key] else { continue }
            tierRates[rideType] = DriverRateSetting(
                minimumFare: max(0, Self.doubleValue(rate["minimumFare"]) ?? 0),
                perMile: max(0, Self.doubleValue(rate["perMile"]) ?? 0),
                perMinute: max(0, Self.doubleValue(rate["perMinute"]) ?? 0),
                useSuggestedPricing: rate["useSuggestedPricing"] as? Bool ?? false
            )
        }
        hasSavedRateSettings = !payload.isEmpty
    }

    private func cacheCurrentRateCard() {
        guard let rateCardCacheKey else { return }
        var payload: [String: [String: Any]] = [:]
        for (rideType, rate) in tierRates {
            payload[RydrRideTierCatalog.canonicalRideType(rideType)] = [
                "minimumFare": rate.minimumFare,
                "perMile": rate.perMile,
                "perMinute": rate.perMinute,
                "useSuggestedPricing": rate.useSuggestedPricing
            ]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        UserDefaults.standard.set(data, forKey: rateCardCacheKey)
    }

    #if DEBUG && targetEnvironment(simulator)
    var drivingAccessTestResponse: DriverDrivingAccess?
    #endif

    private func showDrivingSetupNotice(code: String, title: String, message: String) {
        statusMessage = message
        drivingAccessNotice = DriverDrivingAccess(allowed: false, title: "Before you go online", message: "Complete the highlighted item, then try Go Online again.", buttonTitle: "Got it", reasons: [.init(code: code, title: title, message: message)], checks: nil)
    }

    func requestOnlineToggle() {
        if isOnline { toggleOnline(); return }
        guard !checkingDrivingAccess else { return }
        #if DEBUG && targetEnvironment(simulator)
        if let access = drivingAccessTestResponse {
            canGoOnline = access.allowed
            if !access.allowed { drivingAccessNotice = access; return }
            toggleOnline()
            return
        }
        #endif
        guard let uid = RydrWorkspace.auth.currentUser?.uid, let workspace = RydrWorkspace.identifier else {
            showDrivingSetupNotice(code: "session", title: "Sign in again", message: "Your session is unavailable. Sign out and sign back in to check driving access.")
            return
        }
        checkingDrivingAccess = true
        Task { @MainActor in
            defer { checkingDrivingAccess = false }
            do {
                let access = try await RydrBackendService.drivingAccess()
                guard RydrWorkspace.auth.currentUser?.uid == uid, RydrWorkspace.identifier == workspace else { return }
                canGoOnline = access.allowed
                if !access.allowed { drivingAccessNotice = access; return }
                toggleOnline()
            } catch {
                // No cached approval can replace a fresh backend decision.
                canGoOnline = false
                drivingAccessNotice = DriverDrivingAccess(allowed: false, title: "Let’s reconnect", message: "We couldn’t check your driving access. Please check your connection and try again.", buttonTitle: "Got it", reasons: [.init(code: "connection", title: "Connection needed", message: "Your approval has not changed. Rydr needs a fresh connection before you can go online.")], checks: nil)
            }
        }
    }

    func toggleRequestsAfterRide() {
        guard !isUpdatingRequestPreference else { return }
        activeRideActionError = nil
        isUpdatingRequestPreference = true
        let stop = !stopRequestsAfterRide
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { isUpdatingRequestPreference = false }
            do {
                try await RydrBackendService.setStopRequestsAfterRide(stop)
                stopRequestsAfterRide = stop
                if stop {
                    pendingRequests = []
                    statusMessage = "New requests stopped. Accepted rides remain in your queue."
                } else {
                    statusMessage = "New ride requests resumed."
                }
            } catch { activeRideActionError = error.localizedDescription; statusMessage = "Could not update requests: \(error.localizedDescription)" }
        }
    }

    func releaseQueuedRidesForShift() {
        let rideIds = queuedRideIds
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                for rideId in rideIds {
                    _ = try await RydrBackendService.transitionRide(rideId: rideId, action: "driver_cancel", reason: "Ending shift before queued pickup")
                }
                statusMessage = "Queued rides released. Finish your current ride to go offline."
            } catch { activeRideActionError = error.localizedDescription; statusMessage = "Could not release queued ride: \(error.localizedDescription)" }
        }
    }

    private func finishShiftIfRequested() {
        guard stopRequestsAfterRide else { return }
        isOnline = false
        isSearchingForRides = false
        stopPushingDriverPresence()
        stopRequestListener()
        pendingRequests = []
        updateDriverPresence(online: false)
        statusMessage = "Offline. New requests are stopped."
    }

    func toggleOnline() {
        guard canGoOnline else {
            statusMessage = complianceHoldReason ?? "Go Online unlocks after your driver approval is complete."
            return
        }
        guard hasSavedRateSettings else {
            showDrivingSetupNotice(code: "rate_card", title: "Save your rate card", message: "Open Rate Card, choose your rates, and tap Save before going online.")
            return
        }
        guard !selectedRideTypes.isEmpty else {
            showDrivingSetupNotice(code: "ride_types", title: "Choose your ride types", message: "Open Rate Card and select at least one approved ride type before going online.")
            return
        }
        guard hasReceivedDriverLocation else {
            requestLocationAuth()
            showDrivingSetupNotice(code: "location", title: "Location needed", message: locationPermissionDenied
                ? "Allow Rydr location access in Settings before going online."
                : "Waiting for your current location. Try again in a moment.")
            return
        }

        if !isOnline && stopRequestsAfterRide {
            guard !isUpdatingRequestPreference else { return }
            isUpdatingRequestPreference = true
            Task { @MainActor [weak self] in
                guard let self else { return }
                do {
                    try await RydrBackendService.setStopRequestsAfterRide(false)
                    stopRequestsAfterRide = false
                    isUpdatingRequestPreference = false
                    toggleOnline()
                } catch {
                    isUpdatingRequestPreference = false
                    statusMessage = "Could not resume requests: \(error.localizedDescription)"
                }
            }
            return
        }
        isOnline.toggle()
        if isOnline {
            resumeStandbyIfWaiting(statusMessage: "Standby. Searching for rides.")
            #if DEBUG
            if shouldUseAtlantaPilotLocationInSimulator {
                applyAtlantaPilotLocation()
            } else {
                locationManager.startUpdatingLocation()
            }
            #else
            locationManager.startUpdatingLocation()
            #endif
            startPushingDriverPresence()
            startRequestListener()
        } else {
            isSearchingForRides = false
            stopPushingDriverPresence()
            stopRequestListener()
            updateDriverPresence(online: false)
            pendingRequests = []
            statusMessage = "Offline. You will not receive new ride requests."
        }
    }

    @MainActor
    func prepareForLogout() async {
        if isOnline {
            let location = lastLocation.map {
                RydrBackendService.DriverPresenceLocation(
                    lat: $0.coordinate.latitude,
                    lng: $0.coordinate.longitude,
                    speed: $0.speed,
                    course: $0.course
                )
            }
            let request = RydrBackendService.DriverPresenceRequest(
                online: false,
                selectedRideTypes: Array(selectedRideTypes).sorted(),
                location: location
            )
            do {
                _ = try await RydrBackendService.updateDriverPresence(request)
            } catch {
                RydrCrashReporter.record(error, context: "driver_logout_presence")
            }
        }

        isOnline = false
        isSearchingForRides = false
        stopPushingDriverPresence()
        stopRequestListener()
        stopMapRequestBlipListener()
        locationManager.stopUpdatingLocation()
        pendingRequests = []
        respondingRequestIDs = []
    }

    func refreshMapRequestBlips() {
        startMapRequestBlipListener()
    }

    func selectScheduledMapOpportunity(id: String) {
        guard pendingRequests.isEmpty, activeRide == nil else { return }
        selectedScheduledMapOpportunity = scheduledMapOpportunities.first { $0.id == id }
    }

    func dismissScheduledMapOpportunity() {
        selectedScheduledMapOpportunity = nil
    }

    func acceptScheduledMapOpportunity(_ opportunity: DriverScheduledMapOpportunity) {
        guard !respondingScheduledRideIDs.contains(opportunity.id) else { return }
        respondingScheduledRideIDs.insert(opportunity.id)
        Task { [weak self] in
            do {
                try await RydrBackendService.respondToScheduledRide(requestId: opportunity.id, response: "accept")
                await MainActor.run {
                    self?.respondingScheduledRideIDs.remove(opportunity.id)
                    self?.selectedScheduledMapOpportunity = nil
                    self?.scheduledMapOpportunities.removeAll { $0.id == opportunity.id }
                    self?.statusMessage = opportunity.mode == "chooseMyDriver" && !opportunity.isLockedReplacement
                        ? "You were added as a driver option. The rider will choose from the available drivers."
                        : "Scheduled ride accepted. It is now in My Schedule."
                }
            } catch {
                await MainActor.run {
                    self?.respondingScheduledRideIDs.remove(opportunity.id)
                    self?.statusMessage = "Could not accept scheduled ride: \(error.localizedDescription)"
                }
            }
        }
    }

    func refreshRideFilters() {
        pendingRequests = pendingRequests.filter(canPresentAssignedRequest)
        startMapRequestBlipListener()
        resumeStandbyIfWaiting()
        if isOnline {
            updateDriverPresence(online: true)
        }
    }

    #if DEBUG
    private func applyAtlantaPilotLocation() {
        hasReceivedDriverLocation = true
        lastLocation = DriverMapDefaults.pilotLocation
        mapRegion = DriverMapDefaults.pilotRegion
    }
    #endif

    func submitProfilePhotoForReview(_ image: UIImage) {
        guard RydrWorkspace.auth.currentUser != nil else {
            profilePhotoMessage = "Sign in before updating your profile photo."
            return
        }

        isUploadingProfilePhoto = true
        profilePhotoMessage = nil
        profilePhotoReviewStatus = "pending"

        Task { [weak self] in
            guard let self else { return }
            do {
                let url = try await DriverImageModerationService.shared.submitProfilePhoto(image)
                await MainActor.run {
                    self.isUploadingProfilePhoto = false
                    self.pendingProfilePhotoURL = nil
                    self.profilePhotoURL = url.absoluteString
                    self.profilePhotoReviewStatus = "approved"
                    self.profilePhotoMessage = "Profile photo updated."
                }
            } catch {
                RydrCrashReporter.record(error, context: "submit_driver_profile_photo")
                await MainActor.run {
                    self.isUploadingProfilePhoto = false
                    self.pendingProfilePhotoURL = nil
                    self.profilePhotoReviewStatus = "approved"
                    self.profilePhotoMessage = error.localizedDescription
                }
            }
        }
    }

    func accept(_ request: DriverRideRequest) {
        guard isOnline, !stopRequestsAfterRide else {
            requestErrors[request.id] = "Resume requests and go online to accept this ride request."
            statusMessage = "Resume requests and go online to accept this ride request."
            return
        }
        accept(request, queued: activeRide != nil)
    }

    private func accept(_ request: DriverRideRequest, queued: Bool) {
        if let deadline = request.offerExpiresAt, deadline <= Date() {
            miss(request)
            statusMessage = "This ride offer expired. Looking for your next request."
            return
        }
        guard canPresentAssignedRequest(request) else { return }
        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            requestErrors[request.id] = "Sign in again to accept this ride."
            return
        }
        requestErrors[request.id] = nil
        guard !respondingRequestIDs.contains(request.id) else { return }
        respondingRequestIDs.insert(request.id)
        Task { [weak self] in
            do {
                _ = try await RydrBackendService.transitionRide(rideId: request.id, action: "driver_accept", queued: queued)
                await MainActor.run {
                    self?.respondingRequestIDs.remove(request.id); self?.pendingRequests.removeAll { $0.id == request.id }
                    if queued { self?.statusMessage = "Ride added to queue." } else { self?.isSearchingForRides = false; self?.setActiveRide(DriverActiveRide(id: request.id, data: ["driverId": uid, "riderId": request.riderId, "riderName": request.riderName, "pickup": request.pickup, "dropoff": request.dropoff, "rideType": request.rideType, "status": "accepted"])); self?.statusMessage = "Ride accepted. Head to pickup." }
                    self?.updateDriverPresence(online: true)
                }
            } catch {
                await MainActor.run {
                    let message = "Could not accept ride: \(error.localizedDescription)"
                    self?.requestErrors[request.id] = message
                    self?.statusMessage = message
                    self?.respondingRequestIDs.remove(request.id)
                }
            }
        }
    }

    func decline(_ request: DriverRideRequest) {
        decline(request, message: "You have chosen to decline this ride.")
    }

    func miss(_ request: DriverRideRequest) {
        decline(request, status: "missed", message: "Looks like you missed this ride.")
    }

    private func decline(
        _ request: DriverRideRequest,
        status: String = "declined",
        message: String
    ) {
        guard !respondingRequestIDs.contains(request.id) else { return }
        respondingRequestIDs.insert(request.id)
        Task { [weak self] in
            do {
                _ = try await RydrBackendService.transitionRide(rideId: request.id, action: status == "missed" ? "driver_miss" : "driver_decline")
                await MainActor.run {
                self?.respondingRequestIDs.remove(request.id)
                self?.pendingRequests.removeAll { $0.id == request.id }
                if status == "missed" {
                    self?.upsertLocalNotification(
                        DriverNotificationItem(
                            id: "missed-ride-\(request.id)",
                            type: "missed_ride_request",
                            title: "Missed ride request",
                            message: "\(request.rideType) request from \(request.pickup) expired before you accepted.",
                            createdAt: Date(),
                            isRead: false,
                            source: .local,
                            priority: .high,
                            relatedId: request.id
                        )
                    )
                }
                self?.statusMessage = message
                self?.resumeStandbyIfWaiting()
                }
            } catch {
                await MainActor.run {
                    let message = "Could not dismiss ride: \(error.localizedDescription)"
                    self?.requestErrors[request.id] = message
                    self?.statusMessage = message
                    self?.respondingRequestIDs.remove(request.id)
                }
            }
        }
    }

    func startActiveRideNavigation() {
        performRideAction("start_navigation", successMessage: "Heading to pickup")
    }

    func markArrivedAtPickup() {
        guard let ride = activeRide else { return }
        performRideAction("arrive_pickup", successMessage: "Arrived at pickup")
        recordWaitTimeEvent(ride: ride, waitStage: "pickup_grace_started")
    }

    func markPickupPaidWaitActive() {
        guard let ride = activeRide else { return }
        performRideAction("start_paid_wait", successMessage: "Paid wait started")
        recordWaitTimeEvent(ride: ride, waitStage: "pickup_paid_started")
    }

    func startPassengerRide() {
        guard let ride = activeRide else { return }
        performRideAction("start_ride", successMessage: ride.hasAddedStop ? "Heading to the stop" : "Ride started")
        recordWaitTimeEvent(ride: ride, waitStage: "wait_ended")
    }

    func markArrivedAtStop() {
        guard let ride = activeRide else { return }
        performRideAction("arrive_stop", successMessage: "Arrived at stop")
        recordWaitTimeEvent(ride: ride, waitStage: "stop_paid_started")
    }

    func headToDropoffFromStop() {
        guard let ride = activeRide else { return }
        performRideAction("leave_stop", successMessage: "Heading to drop-off")
        recordWaitTimeEvent(ride: ride, waitStage: "wait_ended")
    }

    @MainActor
    private func publishActionLocation(rideId: String) async throws {
        guard let location = lastLocation, abs(location.timestamp.timeIntervalSinceNow) < 90 else {
            throw NSError(domain: "DriverRide", code: 409, userInfo: [NSLocalizedDescriptionKey: "Waiting for a fresh GPS location. Try again in a moment."])
        }
        try await RydrBackendService.recordRideTelemetry(rideId: rideId, body: .init(
            eventId: UUID().uuidString, lat: location.coordinate.latitude, lng: location.coordinate.longitude,
            speed: location.speed, course: location.course, horizontalAccuracy: location.horizontalAccuracy))
    }

    /// Sends a transition intent. The backend validates it and the ride
    /// listener supplies the resulting official status.
    private func performRideAction(_ action: String, successMessage: String) {
        guard let ride = activeRide else { return }
        guard !isUpdatingActiveRide else { return }
        activeRideActionError = nil
        isUpdatingActiveRide = true
        Task { [weak self] in
            do {
                if ["arrive_pickup", "arrive_stop", "start_ride"].contains(action) {
                    try await self?.publishActionLocation(rideId: ride.id)
                }
                _ = try await RydrBackendService.transitionRide(rideId: ride.id, action: action)
                await MainActor.run { self?.isUpdatingActiveRide = false; self?.statusMessage = successMessage }
            } catch {
                await MainActor.run { self?.isUpdatingActiveRide = false; self?.activeRideActionError = error.localizedDescription; self?.statusMessage = "Could not update ride: \(error.localizedDescription)" }
            }
        }
    }

    private func observePendingRating() {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        ratingListener?.remove()
        ratingListener = db.collection("driverRatingDecisions").document(uid)
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                guard let snapshot, !snapshot.metadata.isFromCache else { return }
                let data = snapshot.data() ?? [:]
                DispatchQueue.main.async {
                    guard let self, RydrWorkspace.auth.currentUser?.uid == uid else { return }
                    if let id = data["rideId"] as? String {
                        self.presentRating(DriverActiveRide(id: id, data: data))
                    } else if let ride = self.completedRideForRating, !self.ratingSaving {
                        self.finishRating(ride.id)
                    }
                }
            }
    }

    private func presentRating(_ ride: DriverActiveRide) {
        guard resolvedRatingID != ride.id, completedRideForRating?.id != ride.id else { return }
        ratingError = nil
        completedRideForRating = ride
        rideObservation.markTerminal(ride.id)
        if activeRide?.id == ride.id { setActiveRide(nil) }
        pendingRequests = []
        isSearchingForRides = false
        statusMessage = "Ride completed."
        updateDriverPresence(online: isOnline)
    }

    func completeActiveRide() {
        guard let ride = activeRide, !isUpdatingActiveRide, completedRideForRating == nil else { return }
        activeRideActionError = nil
        isUpdatingActiveRide = true
        completingRideID = ride.id
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.completingRideID = nil; self.isUpdatingActiveRide = false }
            do {
                try await self.publishActionLocation(rideId: ride.id)
                let response = try await RydrBackendService.transitionRide(rideId: ride.id, action: "complete")
                var completed = ride
                completed.finalDriverPayout = response.outcome.map { Double($0.driverPayoutCents) / 100.0 }
                self.presentRating(completed)
                self.refreshEarningsSummary()
            } catch {
                if self.activeRide?.id == ride.id {
                    self.activeRideActionError = error.localizedDescription
                    self.statusMessage = "Could not complete ride: \(error.localizedDescription)"
                }
            }
        }
    }

    private func finishRating(_ id: String) {
        guard completedRideForRating?.id == id else { return }
        resolvedRatingID = id
        advancingQueue = activeRide == nil && !queuedRideIds.isEmpty
        completedRideForRating = nil
        ratingError = nil
        if activeRide == nil { promoteNextQueuedRideIfAvailable() }
        resumeStandbyIfWaiting(statusMessage: "Ride completed.")
        updateDriverPresence(online: isOnline)
    }

    @MainActor
    func refreshEarningsSummary() {
        let day = DriverEarningsDay.start(at: Date())
        if earningsDay != day {
            earningsDay = day
            earningsSummary.todayEarnings = 0
        }
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        let requestID = UUID()
        earningsRequestID = requestID
        isLoadingEarningsSummary = true
        Task {
            defer {
                if earningsRequestID == requestID { isLoadingEarningsSummary = false }
            }
            guard let summary = try? await DriverEarningsService.shared.fetchSummary(uid: uid),
                  earningsRequestID == requestID,
                  RydrWorkspace.auth.currentUser?.uid == uid,
                  DriverEarningsDay.start(at: Date()) == day else { return }
            earningsSummary = summary
        }
    }

    private func recordWaitTimeEvent(ride: DriverActiveRide, waitStage: String) {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        let now = Date()
        let paidWaitSeconds: Int
        let complimentaryWaitSeconds: Int

        if waitStage == "pickup_grace_started" {
            paidWaitSeconds = 0
            complimentaryWaitSeconds = Int(DriverRidePresentationPolicy.pickupComplimentaryWaitSeconds)
        } else if waitStage == "pickup_paid_started" {
            paidWaitSeconds = DriverRidePresentationPolicy.pickupPaidWaitSeconds(
                waitStartedAt: ride.pickupWaitStartedAt,
                paidWaitStartedAt: ride.pickupPaidWaitStartedAt,
                now: now
            )
            complimentaryWaitSeconds = Int(DriverRidePresentationPolicy.pickupComplimentaryWaitSeconds)
        } else if waitStage == "stop_paid_started" {
            paidWaitSeconds = DriverRidePresentationPolicy.stopPaidWaitSeconds(stopWaitStartedAt: ride.stopWaitStartedAt, now: now)
            complimentaryWaitSeconds = 0
        } else {
            if ride.normalizedStatus == "arrivedAtStop" {
                paidWaitSeconds = DriverRidePresentationPolicy.stopPaidWaitSeconds(stopWaitStartedAt: ride.stopWaitStartedAt, now: now)
                complimentaryWaitSeconds = 0
            } else {
                paidWaitSeconds = DriverRidePresentationPolicy.pickupPaidWaitSeconds(
                    waitStartedAt: ride.pickupWaitStartedAt,
                    paidWaitStartedAt: ride.pickupPaidWaitStartedAt,
                    now: now
                )
                complimentaryWaitSeconds = Int(DriverRidePresentationPolicy.pickupComplimentaryWaitSeconds)
            }
        }

        let event = RydrBackendService.WaitTimeEvent(
            rideId: ride.id,
            driverId: uid,
            riderId: ride.riderId,
            waitStage: waitStage,
            complimentarySeconds: complimentaryWaitSeconds,
            paidWaitSeconds: paidWaitSeconds,
            timestamp: ISO8601DateFormatter().string(from: now)
        )

        Task {
            await RydrBackendService.recordWaitTimeEvent(event)
        }
    }

    func requestAccountDeletion() {
        guard !isRequestingAccountDeletion else { return }
        guard RydrWorkspace.auth.currentUser != nil else {
            accountDeletionMessage = "Sign in before requesting account deletion."
            return
        }

        isRequestingAccountDeletion = true
        accountDeletionMessage = nil

        let request = RydrBackendService.AccountDeletionRequest(
            reason: nil
        )

        Task { [weak self] in
            do {
                guard RydrBackendService.isConfigured else { throw URLError(.badURL) }
                try await RydrBackendService.requestAccountDeletion(request)

                await MainActor.run {
                    self?.isRequestingAccountDeletion = false
                    self?.accountDeletionMessage = "Your account deletion request has been submitted."
                }
            } catch {
                RydrCrashReporter.record(error, context: "request_account_deletion")
                await MainActor.run {
                    self?.isRequestingAccountDeletion = false
                    self?.accountDeletionMessage = "We could not submit your request right now. Please try again."
                }
            }
        }
    }

    func submitRiderRating(ride: DriverActiveRide, rating: Int?, feedback: String, skip: Bool = false) {
        guard completedRideForRating?.id == ride.id, !ratingSaving else { return }
        ratingSaving = true
        ratingError = nil
        let body = RydrBackendService.RideRatingRequest(
            rating: rating, feedback: feedback.trimmingCharacters(in: .whitespacesAndNewlines),
            compliments: [], favoriteDriver: false, skip: skip
        )
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.ratingSaving = false }
            do {
                try await RydrBackendService.submitRideRating(rideId: ride.id, body: body)
                self.finishRating(ride.id)
            } catch {
                self.ratingError = "Couldn’t save your choice. Please retry. \(error.localizedDescription)"
            }
        }
    }

    func sendMessageToRider(ride: DriverActiveRide, text: String) async throws {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let encrypted = try DriverRideChatCrypto.encrypt(trimmed, rideId: ride.id, riderId: ride.riderId, driverId: uid)

        let chatRef = db.collection("rideChats").document(ride.id)
        try await chatRef.collection("messages").addDocument(data: [
            "senderId": uid,
            "senderRole": "driver",
            "ciphertext": encrypted.ciphertext,
            "nonce": encrypted.nonce,
            "algorithm": encrypted.algorithm,
            "keyVersion": encrypted.keyVersion,
            "recipientKeyIds": encrypted.recipientKeyIds,
            "createdAt": FieldValue.serverTimestamp(),
            "isRead": false
        ])
    }

    func recordDriverOnlyRidePreferenceNote(ride: DriverActiveRide, preferences: DriverVisibleRidePreferences) {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        Task { [weak self] in
            do {
                try await DriverRideChatService().addDriverPrivatePreferenceNote(
                    rideId: ride.id,
                    riderId: ride.riderId,
                    driverId: uid,
                    summaryText: preferences.summaryText
                )
            } catch {
                await MainActor.run {
                    RydrCrashReporter.record(error, context: "record_driver_private_preference_note")
                    self?.statusMessage = "Preferences shown, but the driver-only note was not saved."
                }
            }
        }
    }

    func cancelActiveRide(reason: String) {
        guard let ride = activeRide else { return }
        let trimmedReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let cancellationReason = trimmedReason.isEmpty ? "Other" : trimmedReason
        Task { [weak self] in
            do {
                if cancellationReason == "Rider no-show" { try await self?.publishActionLocation(rideId: ride.id) }
                _ = try await RydrBackendService.transitionRide(rideId: ride.id, action: "driver_cancel", reason: cancellationReason)
                await MainActor.run { self?.setActiveRide(nil); self?.statusMessage = "Ride cancelled: \(cancellationReason)."; self?.promoteNextQueuedRideIfAvailable(); self?.resumeStandbyIfWaiting(); self?.updateDriverPresence(online: self?.isOnline ?? false) }
            } catch { await MainActor.run { self?.activeRideActionError = error.localizedDescription; self?.statusMessage = "Could not cancel ride: \(error.localizedDescription)" } }
        }
    }

    private func promoteNextQueuedRideIfAvailable() {
        guard completedRideForRating == nil, RydrWorkspace.auth.currentUser != nil else {
            advancingQueue = false
            return
        }
        Task { @MainActor [weak self] in
            defer { self?.advancingQueue = false }
            do {
                let promotion = try await RydrBackendService.promoteNextQueuedRide()
                guard promotion.promoted, let rideId = promotion.rideId else {
                    await MainActor.run { self?.finishShiftIfRequested(); self?.resumeStandbyIfWaiting() }
                    return
                }
                let doc = try await self?.db.collection("rides").document(rideId).getDocument()
                await MainActor.run {
                    guard let self, let data = doc?.data() else { return }
                    self.setActiveRide(DriverActiveRide(id: rideId, data: data))
                    self.statusMessage = "Queued ride is now active. Head to pickup."
                    self.updateDriverPresence(online: self.isOnline)
                }
            } catch {
                await MainActor.run {
                    self?.statusMessage = "Could not start queued ride: \(error.localizedDescription)"
                }
            }
        }
    }

    private func startPushingDriverPresence() {
        updateDriverPresence(online: true)
        locationTimer?.invalidate()
        locationTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            self?.updateDriverPresence(online: true)
        }
    }

    private func stopPushingDriverPresence() {
        locationTimer?.invalidate()
        locationTimer = nil
    }

    private func startObservingDriverEligibility() {
        driverListener?.remove()
        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            canGoOnline = false
            return
        }

        driverListener = db.collection("drivers").document(uid).addSnapshotListener { [weak self] snapshot, error in
            guard let self else { return }
            guard let data = snapshot?.data(), error == nil else {
                DispatchQueue.main.async { self.canGoOnline = false }
                return
            }

            DispatchQueue.main.async {
                self.stopRequestsAfterRide = data["stopRequestsAfterRide"] as? Bool ?? false
                if self.stopRequestsAfterRide { self.pendingRequests = [] }
                self.canGoOnline = DriverApprovalPolicy.isApproved(data: data)
                Task { @MainActor in
                    if let access = try? await RydrBackendService.drivingAccess(), RydrWorkspace.auth.currentUser?.uid == uid {
                        self.complianceHoldReason = access.allowed ? nil : access.reasons.map(\.message).joined(separator: " ")
                        self.canGoOnline = access.allowed
                        if self.drivingAccessNotice != nil { self.drivingAccessNotice = access.allowed ? nil : access }
                        if !access.allowed {
                            self.isOnline = false; self.isSearchingForRides = false; self.pendingRequests = []
                            self.stopPushingDriverPresence(); self.stopRequestListener()
                        }
                    }
                }
                self.driverDisplayName = Self.publicDisplayName(from: data, authUser: RydrWorkspace.auth.currentUser)
                self.driverRating = Self.doubleValue(data["rating"]) ?? self.driverRating
                self.driverRatingCount = Self.intValue(data["ratingCount"]) ?? self.driverRatingCount
                self.applyVehicleEligibility(from: data)
                self.profilePhotoURL = data["profilePhotoURL"] as? String
                self.pendingProfilePhotoURL = data["pendingProfilePhotoURL"] as? String
                self.profilePhotoReviewStatus = data["profilePhotoReviewStatus"] as? String ?? (self.pendingProfilePhotoURL == nil ? "approved" : "pending")
            }
        }
    }

    private func startRequestListener() {
        requestListener?.remove()
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }

        requestListener = db.collection("rideRequests")
            .whereField("driverId", isEqualTo: uid)
            .whereField("status", isEqualTo: "pending")
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    if let error {
                        self?.statusMessage = "Request listener error: \(error.localizedDescription)"
                        return
                    }
                    let requests = snapshot?.documents
                        .map(DriverRideRequest.init(document:))
                        .filter { self?.canPresentAssignedRequest($0) == true }
                        .sorted(by: { lhs, rhs in self?.sortAssignedRequests(lhs, rhs) ?? false }) ?? []
                    self?.applyPendingRideNotifications(requests)
                    self?.pendingRequests = (self?.isOnline == true && self?.stopRequestsAfterRide == false) ? requests : []
                    self?.autoAcceptPendingQueuedRequestsIfNeeded()
                    if self?.pendingRequests.isEmpty == false {
                        self?.isSearchingForRides = false
                    } else {
                        self?.resumeStandbyIfWaiting()
                    }
                }
            }
    }

    private func autoAcceptPendingQueuedRequestsIfNeeded() {
        guard isOnline, !stopRequestsAfterRide, autoAcceptQueuedRides, activeRide != nil else { return }
        guard let request = pendingRequests.first(where: { !respondingRequestIDs.contains($0.id) }) else { return }
        accept(request, queued: true)
    }

    private func stopRequestListener() {
        requestListener?.remove()
        requestListener = nil
    }

    private func startNotificationListeners() {
        notificationListener?.remove()
        safetyPenaltyNotificationListener?.remove()
        appealNotificationListener?.remove()

        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            systemNotifications = []
            localNotifications = [:]
            refreshNotifications()
            return
        }

        notificationListener = db.collection("drivers")
            .document(uid)
            .collection("notifications")
            .order(by: "createdAt", descending: true)
            .limit(to: 100)
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if let error {
                        self.notificationErrorMessage = "Notifications could not be loaded: \(error.localizedDescription)"
                        return
                    }
                    self.notificationErrorMessage = nil
                    self.systemNotifications = (snapshot?.documents ?? [])
                        .filter { document in
                            let data = document.data()
                            return (data["isDismissed"] as? Bool ?? false) == false
                                && data["dismissedAt"] == nil
                        }
                        .map(DriverNotificationItem.init(document:))
                    self.refreshNotifications()
                }
            }

        safetyPenaltyNotificationListener = db.collection("driverSafetyPenalties")
            .whereField("driverId", isEqualTo: uid)
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard let self, error == nil else { return }
                    let penalties = (snapshot?.documents ?? []).compactMap(DriverSafetyPenalty.init(document:))
                    penalties.forEach { penalty in
                        self.upsertLocalNotification(
                            DriverNotificationItem(
                                id: "safety-penalty-\(penalty.id)",
                                type: "safety_penalty",
                                title: "Safety marker added",
                                message: "\(penalty.categoryLabel): \(penalty.description)",
                                createdAt: penalty.createdAt ?? Date(),
                                isRead: self.readLocalNotificationIDs.contains("safety-penalty-\(penalty.id)"),
                                source: .local,
                                priority: penalty.requiresInvestigationHold ? .urgent : .high,
                                relatedId: penalty.id
                            )
                        )
                    }
                }
            }

        appealNotificationListener = db.collection("driverSafetyPenaltyAppeals")
            .whereField("driverId", isEqualTo: uid)
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard let self, error == nil else { return }
                    let appeals = (snapshot?.documents ?? []).compactMap(DriverPenaltyAppeal.init(document:))
                    appeals
                        .filter { $0.status.lowercased() != "submitted" }
                        .forEach { appeal in
                            self.upsertLocalNotification(
                                DriverNotificationItem(
                                    id: "appeal-decision-\(appeal.id)",
                                    type: "appeal_decision",
                                    title: "Appeal decision updated",
                                    message: "Your safety appeal status changed to \(appeal.status.replacingOccurrences(of: "_", with: " ")).",
                                    createdAt: appeal.createdAt ?? Date(),
                                    isRead: self.readLocalNotificationIDs.contains("appeal-decision-\(appeal.id)"),
                                    source: .local,
                                    priority: .high,
                                    relatedId: appeal.id
                                )
                            )
                        }
                }
            }
    }

    private func applyPendingRideNotifications(_ requests: [DriverRideRequest]) {
        for request in requests where !seenPendingRideRequestIDs.contains(request.id) {
            seenPendingRideRequestIDs.insert(request.id)
            upsertLocalNotification(
                DriverNotificationItem(
                    id: "new-ride-\(request.id)",
                    type: "new_ride_request",
                    title: "New ride request",
                    message: "\(request.rideType) request from \(request.pickup).",
                    createdAt: request.createdAt ?? Date(),
                    isRead: readLocalNotificationIDs.contains("new-ride-\(request.id)"),
                    source: .local,
                    priority: .urgent,
                    relatedId: request.id
                )
            )
        }
    }

    private func applyDemandNotification(_ demand: DriverDemandSnapshot) {
        guard demand.level == .high || demand.level == .moderate else { return }
        let levelKey = demand.level == .high ? "high" : "moderate"
        let bucket = Int(Date().timeIntervalSince1970 / 900)
        let id = "demand-\(levelKey)-\(bucket)"
        guard !seenDemandNotificationBuckets.contains(id) else { return }
        seenDemandNotificationBuckets.insert(id)
        upsertLocalNotification(
            DriverNotificationItem(
                id: id,
                type: demand.level == .high ? "demand_high" : "demand_moderate",
                title: demand.level == .high ? "High demand nearby" : "Demand building nearby",
                message: "\(demand.nearbyRequestCount) recent requests within \(Int(demand.radiusMiles.rounded())) miles. \(demand.paceText).",
                createdAt: Date(),
                isRead: readLocalNotificationIDs.contains(id),
                source: .local,
                priority: demand.level == .high ? .high : .normal
            )
        )
    }

    private func upsertLocalNotification(_ item: DriverNotificationItem) {
        guard !dismissedLocalNotificationIDs.contains(item.id) else { return }
        var next = item
        if readLocalNotificationIDs.contains(item.id) {
            next.isRead = true
        }
        localNotifications[item.id] = next
        refreshNotifications()
    }

    private func refreshNotifications() {
        let combined = systemNotifications + Array(localNotifications.values)
        driverNotifications = combined.sorted(by: DriverNotificationItem.sort)
        unreadNotificationCount = driverNotifications.filter { !$0.isRead }.count
    }

    func markNotificationRead(_ notification: DriverNotificationItem) {
        guard !notification.isRead else { return }

        switch notification.source {
        case .system:
            guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
            db.collection("drivers")
                .document(uid)
                .collection("notifications")
                .document(notification.id)
                .updateData([
                    "isRead": true,
                    "readAt": FieldValue.serverTimestamp()
                ])
        case .local:
            readLocalNotificationIDs.insert(notification.id)
            persistReadLocalNotificationIDs()
            if var existing = localNotifications[notification.id] {
                existing.isRead = true
                localNotifications[notification.id] = existing
                refreshNotifications()
            }
        }
    }

    func markAllNotificationsRead() {
        driverNotifications.forEach { markNotificationRead($0) }
    }

    func dismissNotification(_ notification: DriverNotificationItem) {
        switch notification.source {
        case .system:
            guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
            db.collection("drivers")
                .document(uid)
                .collection("notifications")
                .document(notification.id)
                .updateData([
                    "isDismissed": true,
                    "dismissedAt": FieldValue.serverTimestamp()
                ])
        case .local:
            dismissedLocalNotificationIDs.insert(notification.id)
            persistDismissedLocalNotificationIDs()
            localNotifications.removeValue(forKey: notification.id)
            refreshNotifications()
        }
    }

    private func loadReadLocalNotificationIDs() {
        let stored = UserDefaults.standard.stringArray(forKey: readLocalNotificationIDsKey) ?? []
        readLocalNotificationIDs = Set(stored)
    }

    private func persistReadLocalNotificationIDs() {
        UserDefaults.standard.set(Array(readLocalNotificationIDs), forKey: readLocalNotificationIDsKey)
    }

    private func loadDismissedLocalNotificationIDs() {
        let stored = UserDefaults.standard.stringArray(forKey: dismissedLocalNotificationIDsKey) ?? []
        dismissedLocalNotificationIDs = Set(stored)
    }

    private func persistDismissedLocalNotificationIDs() {
        UserDefaults.standard.set(Array(dismissedLocalNotificationIDs), forKey: dismissedLocalNotificationIDsKey)
    }

    private func startMapRequestBlipListener() {
        mapRequestBlipListener?.remove()
        mapRequestBlipListener = db.collection("rideRequestSignals")
            .whereField("status", isEqualTo: "pending")
            .limit(to: 50)
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if let error {
                        self.statusMessage = "Map request listener error: \(error.localizedDescription)"
                        self.mapRideRequestBlips = []
                        return
                    }

                    let liveRequests = snapshot?.documents
                        .map(DriverRideRequest.init(document:)) ?? []
                    self.refreshBackendDemand()

                    let visibleRequests = liveRequests
                        .filter { request in
                            self.canShowRadarBlip(for: request)
                        }
                    self.mapRideRequestBlips = self.privacySafeRadarBlips(from: visibleRequests)
                }
            }
    }

    private func startScheduledMapOpportunityListener() {
        scheduledMapOpportunityListener?.remove()
        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            scheduledMapOpportunities = []
            selectedScheduledMapOpportunity = nil
            return
        }

        scheduledMapOpportunityListener = db.collectionGroup("opportunities")
            .whereField("driverId", isEqualTo: uid)
            .whereField("status", isEqualTo: "available")
            .addSnapshotListener { [weak self] snapshot, error in
                Task { [weak self] in
                    guard let self else { return }
                    if let error {
                        await MainActor.run {
                            self.statusMessage = "Scheduled ride map error: \(error.localizedDescription)"
                            self.scheduledMapOpportunities = []
                            self.selectedScheduledMapOpportunity = nil
                        }
                        return
                    }

                    let opportunities = await Self.openScheduledMapOpportunities(from: snapshot?.documents ?? [])
                    await MainActor.run {
                        self.scheduledMapOpportunities = opportunities
                        if let selected = self.selectedScheduledMapOpportunity,
                           !opportunities.contains(where: { $0.id == selected.id }) {
                            self.selectedScheduledMapOpportunity = nil
                        }
                    }
                }
            }
    }

    private static func openScheduledMapOpportunities(
        from documents: [QueryDocumentSnapshot]
    ) async -> [DriverScheduledMapOpportunity] {
        let openStatuses: Set<String> = [
            "seekingDrivers",
            "awaitingRiderSelection",
            "replacementSearching",
            "replacementApprovalRequired"
        ]
        let now = Date()
        var opportunities: [DriverScheduledMapOpportunity] = []
        for document in documents {
            let data = document.data()
            guard let requestRef = document.reference.parent.parent,
                  let request = try? await requestRef.getDocument(),
                  request.exists,
                  let requestStatus = request.data()?["status"] as? String,
                  openStatuses.contains(requestStatus),
                  let scheduledAt = (data["scheduledPickupAt"] as? Timestamp)?.dateValue(),
                  scheduledAt > now,
                  let coordinateData = data["pickupCoordinate"] as? [String: Any],
                  let latitude = doubleValue(coordinateData["lat"] ?? coordinateData["latitude"]),
                  let longitude = doubleValue(coordinateData["lng"] ?? coordinateData["longitude"]),
                  let quote = data["quote"] as? [String: Any] else { continue }
            opportunities.append(DriverScheduledMapOpportunity(
                id: requestRef.documentID,
                mode: data["mode"] as? String ?? "quickSchedule",
                isLockedReplacement: data["lockedReplacementFare"] as? Bool ?? false,
                pickup: data["pickup"] as? String ?? "Pickup",
                dropoff: data["dropoff"] as? String ?? "Destination",
                rideType: data["rideType"] as? String ?? "Rydr",
                scheduledPickupAt: scheduledAt,
                totalCents: Int(doubleValue(quote["totalCents"]) ?? 0),
                coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
            ))
        }
        return opportunities.sorted { $0.scheduledPickupAt < $1.scheduledPickupAt }
    }

    private func refreshBackendDemand() {
        let rideTypes = eligibleRideTypes.isEmpty
            ? DriverDashboardVM.availableRideTypes
            : eligibleRideTypes
        let request = RydrBackendService.DriverDemandRequest(
            rideTypes: rideTypes
        )
        Task { [weak self] in
            do {
                let response = try await RydrBackendService.fetchDriverDemand(request)
                await MainActor.run {
                    guard let self else { return }
                    let overallLevel = DriverDemandLevel(rawValue: response.level) ?? .low
                    let snapshot = DriverDemandSnapshot(
                        level: overallLevel,
                        paceText: response.paceText,
                        nearbyRequestCount: response.nearbyRequestCount,
                        radiusMiles: response.radiusMiles
                    )
                    self.demandSnapshot = snapshot
                    var levels: [String: DriverDemandLevel] = [:]
                    var suggestions: [String: DriverRateSetting] = [:]
                    for (rideType, tier) in response.byRideType {
                        let key = RydrRideTierCatalog.canonicalRideType(rideType)
                        levels[key] = DriverDemandLevel(rawValue: tier.level) ?? .low
                        suggestions[key] = DriverRateSetting(
                            minimumFare: Double(tier.suggestedRates.minimumFareCents) / 100,
                            perMile: Double(tier.suggestedRates.perMileCents) / 100,
                            perMinute: Double(tier.suggestedRates.perMinuteCents) / 100,
                            useSuggestedPricing: true
                        )
                    }
                    self.demandByRideType = levels
                    self.suggestedRatesByRideType = suggestions
                    self.applyDemandNotification(snapshot)
                }
            } catch {
                RydrCrashReporter.record(error, context: "driver_demand_snapshot")
            }
        }
    }

    private func canShowRadarBlip(for request: DriverRideRequest) -> Bool {
        guard request.pickupCoordinate != nil else { return false }
        guard !isRadarBlipExpired(request) else { return false }

        let eligible = Set(eligibleRideTypes.map(RydrRideTierCatalog.canonicalRideType))
        guard eligible.isEmpty || eligible.contains(RydrRideTierCatalog.canonicalRideType(request.rideType)) else { return false }

        return true
    }

    private func isRadarBlipExpired(_ request: DriverRideRequest) -> Bool {
        guard let createdAt = request.createdAt else { return false }
        return Date().timeIntervalSince(createdAt) > radarBlipLifetime(for: request)
    }

    private func privacySafeRadarBlips(from requests: [DriverRideRequest]) -> [DriverRideRadarBlip] {
        requests
            .filter(canShowRadarBlip(for:))
            .compactMap { request in
                guard let pickupCoordinate = request.pickupCoordinate else { return nil }
                let createdAt = request.createdAt ?? Date()
                return DriverRideRadarBlip(
                    id: request.id,
                    coordinate: fuzzedRadarCoordinate(for: request.id, pickupCoordinate: pickupCoordinate),
                    expiresAt: createdAt.addingTimeInterval(radarBlipLifetime(for: request))
                )
            }
    }

    private func matchesRideFilters(_ request: DriverRideRequest) -> Bool {
        guard let pickupCoordinate = request.pickupCoordinate else { return false }
        let driverCoordinate = activeRide?.dropoffCoordinate ?? lastLocation?.coordinate ?? mapRegion.center
        let driverLocation = CLLocation(latitude: driverCoordinate.latitude, longitude: driverCoordinate.longitude)
        let pickupLocation = CLLocation(latitude: pickupCoordinate.latitude, longitude: pickupCoordinate.longitude)
        let pickupMiles = driverLocation.distance(from: pickupLocation) / 1609.344
        if rideFilterPreferences.workZoneEnabled {
            guard pickupMiles <= rideFilterPreferences.effectivePickupMiles else { return false }
            guard let dropoffCoordinate = request.dropoffCoordinate else { return false }
            let dropoffLocation = CLLocation(latitude: dropoffCoordinate.latitude, longitude: dropoffCoordinate.longitude)
            let dropoffMiles = driverLocation.distance(from: dropoffLocation) / 1609.344
            guard dropoffMiles <= rideFilterPreferences.effectivePickupMiles else { return false }
        }

        if rideFilterPreferences.prioritizeLongerRides, !rideFilterPreferences.prioritizeShorterRides {
            guard let miles = request.estimatedDistanceMiles, miles >= 15 else { return false }
        }

        if rideFilterPreferences.prioritizeShorterRides, !rideFilterPreferences.prioritizeLongerRides {
            guard let miles = request.estimatedDistanceMiles, miles < 15 else { return false }
        }

        guard rideFilterPreferences.hasDestinationFilter,
              let destinationCoordinate = rideFilterPreferences.destinationCoordinate else {
            return true
        }

        guard let dropoffCoordinate = request.dropoffCoordinate else { return false }
        let routeProgress = projectedRouteProgress(
            point: dropoffCoordinate,
            start: driverCoordinate,
            end: destinationCoordinate
        )
        guard routeProgress >= 0, routeProgress <= 1 else { return false }

        let destinationLocation = CLLocation(latitude: destinationCoordinate.latitude, longitude: destinationCoordinate.longitude)
        let pickupToDestinationMiles = pickupLocation.distance(from: destinationLocation) / 1609.344
        let dropoffLocation = CLLocation(latitude: dropoffCoordinate.latitude, longitude: dropoffCoordinate.longitude)
        let dropoffToDestinationMiles = dropoffLocation.distance(from: destinationLocation) / 1609.344
        let corridorMiles = distanceFromPointToSegmentMiles(
            point: dropoffCoordinate,
            start: driverCoordinate,
            end: destinationCoordinate
        )

        return dropoffToDestinationMiles <= pickupToDestinationMiles
            && corridorMiles <= rideFilterPreferences.destinationCorridor.miles
    }

    private func canPresentAssignedRequest(_ request: DriverRideRequest) -> Bool {
        guard completedRideForRating == nil, queuedRideIds.isEmpty else { return false }
        if let activeRide {
            guard ["inProgress", "navigatingToDropoff"].contains(activeRide.status),
                  let miles = request.queueMiles, (0...4).contains(miles) else { return false }
        } else if request.queueMiles != nil { return false }
        guard request.dispatchStatus == "offered" || request.dispatchStatus == "rematching" else { return false }
        if let offerExpiresAt = request.offerExpiresAt, offerExpiresAt <= Date() { return false }
        let eligible = Set(eligibleRideTypes.map(RydrRideTierCatalog.canonicalRideType))
        guard eligible.contains(RydrRideTierCatalog.canonicalRideType(request.rideType)) else { return false }

        let selected = Set(selectedRideTypes.map(RydrRideTierCatalog.canonicalRideType))
        guard selected.isEmpty || selected.contains(RydrRideTierCatalog.canonicalRideType(request.rideType)) else { return false }

        return matchesRideFilters(request)
    }

    private func sortAssignedRequests(_ lhs: DriverRideRequest, _ rhs: DriverRideRequest) -> Bool {
        if rideFilterPreferences.showPremiumFirst && hasPremiumRideEligibility {
            let leftPremium = isPremiumRideType(lhs.rideType)
            let rightPremium = isPremiumRideType(rhs.rideType)
            if leftPremium != rightPremium { return leftPremium }
        }

        if rideFilterPreferences.prioritizeLongerRides, !rideFilterPreferences.prioritizeShorterRides {
            return (lhs.estimatedDistanceMiles ?? 0) > (rhs.estimatedDistanceMiles ?? 0)
        }

        if rideFilterPreferences.prioritizeShorterRides, !rideFilterPreferences.prioritizeLongerRides {
            return (lhs.estimatedDistanceMiles ?? .greatestFiniteMagnitude) < (rhs.estimatedDistanceMiles ?? .greatestFiniteMagnitude)
        }

        return (lhs.createdAt ?? .distantPast) < (rhs.createdAt ?? .distantPast)
    }

    private func isPremiumRideType(_ rideType: String) -> Bool {
        let canonical = RydrRideTierCatalog.canonicalRideType(rideType)
        return canonical == "xl" || canonical == "prestine" || canonical == "executive"
    }

    private func projectedRouteProgress(
        point: CLLocationCoordinate2D,
        start: CLLocationCoordinate2D,
        end: CLLocationCoordinate2D
    ) -> Double {
        let centerLatitude = start.latitude * .pi / 180
        func xy(_ coordinate: CLLocationCoordinate2D) -> CGPoint {
            CGPoint(
                x: coordinate.longitude * 69.0 * cos(centerLatitude),
                y: coordinate.latitude * 69.0
            )
        }

        let p = xy(point)
        let a = xy(start)
        let b = xy(end)
        let dx = b.x - a.x
        let dy = b.y - a.y
        guard dx != 0 || dy != 0 else { return 0 }
        return ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)
    }

    private func distanceFromPointToSegmentMiles(
        point: CLLocationCoordinate2D,
        start: CLLocationCoordinate2D,
        end: CLLocationCoordinate2D
    ) -> Double {
        let centerLatitude = start.latitude * .pi / 180
        func xy(_ coordinate: CLLocationCoordinate2D) -> CGPoint {
            CGPoint(
                x: coordinate.longitude * 69.0 * cos(centerLatitude),
                y: coordinate.latitude * 69.0
            )
        }

        let p = xy(point)
        let a = xy(start)
        let b = xy(end)
        let dx = b.x - a.x
        let dy = b.y - a.y
        guard dx != 0 || dy != 0 else {
            return hypot(p.x - a.x, p.y - a.y)
        }

        let t = max(0, min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)))
        let projected = CGPoint(x: a.x + t * dx, y: a.y + t * dy)
        return hypot(p.x - projected.x, p.y - projected.y)
    }

    private func fuzzedRadarCoordinate(for id: String, pickupCoordinate: CLLocationCoordinate2D) -> CLLocationCoordinate2D {
        let zoneSize = 0.01
        let roundedLat = (pickupCoordinate.latitude / zoneSize).rounded() * zoneSize
        let roundedLng = (pickupCoordinate.longitude / zoneSize).rounded() * zoneSize

        let hash = abs(id.hashValue)
        let bearing = Double(hash % 360) * .pi / 180
        let distanceMiles = 0.25 + (Double((hash / 360) % 25) / 100.0)
        let latOffset = (distanceMiles / 69.0) * cos(bearing)
        let lngOffset = (distanceMiles / max(1, 69.0 * cos(roundedLat * .pi / 180))) * sin(bearing)

        return CLLocationCoordinate2D(latitude: roundedLat + latOffset, longitude: roundedLng + lngOffset)
    }

    private func radarBlipLifetime(for request: DriverRideRequest) -> TimeInterval {
        30 + Double(abs(request.id.hashValue) % 31)
    }

    private func stopMapRequestBlipListener() {
        mapRequestBlipListener?.remove()
        mapRequestBlipListener = nil
        mapRideRequestBlips = []
    }

    private func startActiveRideListener() {
        activeRideListener?.remove()
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }

        activeRideListener = db.collection("rides")
            .whereField("driverId", isEqualTo: uid)
            .whereField("status", in: ["accepted", "enRouteToPickup", "navigatingToPickup", "arrived", "arrivedAtPickup", "waitingForRider", "inProgress", "navigatingToStop", "arrivedAtStop", "waitingAtStop", "navigatingToDropoff"])
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard error == nil else {
                        self?.statusMessage = "Active ride listener error: \(error?.localizedDescription ?? "Unknown error")"
                        return
                    }
                    self?.queuedRideIds = snapshot?.documents.filter { ($0.data()["driverQueueStatus"] as? String) == "queued" }.map(\.documentID) ?? []
                    let activeDocuments = snapshot?.documents.filter {
                        ($0.data()["driverQueueStatus"] as? String) != "queued" && (self?.rideObservation.allows($0.documentID) ?? true)
                    } ?? []
                    guard let doc = activeDocuments.first else {
                        if let removedRide = self?.activeRide {
                            // Query removals can race document snapshots or cached results.
                            // Confirm the terminal server state before clearing this ride.
                            self?.reconcileActiveRide(rideId: removedRide.id)
                        } else {
                            self?.resumeStandbyIfWaiting()
                        }
                        return
                    }
                    self?.setActiveRide(DriverActiveRide(id: doc.documentID, data: doc.data()))
                    self?.isSearchingForRides = false
                }
            }
    }

    private func setActiveRide(_ ride: DriverActiveRide?) {
        if let ride, !rideObservation.allows(ride.id) { return }
        activeRide = ride
        pendingRequests = pendingRequests.filter(canPresentAssignedRequest)
        locationManager.activityType = .automotiveNavigation
        locationManager.desiredAccuracy = ride == nil ? kCLLocationAccuracyBest : kCLLocationAccuracyBestForNavigation
        locationManager.distanceFilter = ride == nil ? 10 : 2
        // Keep one document listener for a ride. Telemetry/query snapshots must
        // not tear it down and leave a gap exactly when cancellation arrives.
        if let ride, activeRideObservedID == ride.id { return }
        activeRideObservedID = ride?.id
        lastTripTelemetryAt = nil
        lastTripTelemetryLocation = nil
        activeRideRecoveryTimer?.invalidate()
        activeRideRecoveryTimer = nil
        activeRideDocumentListener?.remove()
        activeRideDocumentListener = nil

        guard let ride else { return }
        activeRideRecoveryTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            self?.reconcileActiveRide(rideId: ride.id)
        }
        activeRideDocumentListener = db.collection("rides").document(ride.id)
            .addSnapshotListener { [weak self] snapshot, error in
                DispatchQueue.main.async {
                    guard let self, self.activeRide?.id == ride.id else { return }
                    if let error {
                        self.statusMessage = "Active ride update error: \(error.localizedDescription)"
                        return
                    }
                    guard let data = snapshot?.data() else {
                        guard snapshot?.metadata.isFromCache == false else { return }
                        self.rideObservation.markTerminal(ride.id)
                        self.setActiveRide(nil)
                        self.resumeStandbyIfWaiting()
                        self.updateDriverPresence(online: self.isOnline)
                        return
                    }

                    let status = data["status"] as? String ?? ""
                    if Self.isTerminalCancellationStatus(status) {
                        let cancelledRide = DriverActiveRide(id: ride.id, data: data)
                        self.rideObservation.markTerminal(ride.id)
                        self.setActiveRide(nil)
                        if status == "riderCancelled" || status == "adminCancelled" || status == "cancelled" {
                            self.presentRiderCancellationAlert(for: cancelledRide)
                        }
                        self.resumeStandbyIfWaiting()
                        self.updateDriverPresence(online: self.isOnline)
                        return
                    }

                    if status == "completed" { return }
                    self.setActiveRide(DriverActiveRide(id: ride.id, data: data))
                }
            }
    }

    private func reconcileActiveRide(rideId: String) {
        guard activeRide?.id == rideId, !activeRideRecoveryInFlight else { return }
        activeRideRecoveryInFlight = true
        db.collection("rides").document(rideId).getDocument(source: .server) { [weak self] snapshot, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.activeRideRecoveryInFlight = false
                guard error == nil, self.activeRide?.id == rideId, let data = snapshot?.data() else { return }
                let status = data["status"] as? String ?? ""
                if status == "completed", self.completingRideID == rideId { return }
                if Self.isTerminalCancellationStatus(status) || status == "completed" {
                    let ride = DriverActiveRide(id: rideId, data: data)
                    self.rideObservation.markTerminal(rideId)
                    self.setActiveRide(nil)
                    if ["riderCancelled", "adminCancelled", "cancelled"].contains(status) {
                        self.presentRiderCancellationAlert(for: ride)
                    }
                    self.resumeStandbyIfWaiting()
                    self.updateDriverPresence(online: self.isOnline)
                }
            }
        }
    }

    private static func isTerminalCancellationStatus(_ status: String) -> Bool {
        status == "riderCancelled" || status == "driverCancelled" || status == "adminCancelled" || status == "cancelled"
    }

    private func presentRiderCancellationAlert(for ride: DriverActiveRide) {
        cancellationSoundPlayer.play()
        statusMessage = "Rider cancelled. Sorry for the inconvenience. Looking for your next request."
        let id = "ride-cancelled-\(ride.id)"
        upsertLocalNotification(
            DriverNotificationItem(
                id: id,
                type: "ride_cancelled",
                title: "Ride cancelled",
                message: "The rider cancelled this ride. Sorry for the inconvenience. We'll keep looking for nearby requests.",
                createdAt: Date(),
                isRead: readLocalNotificationIDs.contains(id),
                source: .local,
                priority: .high,
                relatedId: ride.id
            )
        )
    }

    private func resumeStandbyIfWaiting(statusMessage: String? = nil) {
        if let statusMessage {
            self.statusMessage = statusMessage
        }

        guard isOnline else {
            isSearchingForRides = false
            return
        }

        isSearchingForRides = completedRideForRating == nil && activeRide == nil && queuedRideIds.isEmpty && pendingRequests.isEmpty
    }

    private func publishDriverProfile() {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        db.collection("drivers").document(uid).setData([
            "standardDispatchEnabled": true,
            "selectedRideTypes": Array(selectedRideTypes).sorted(),
            "updatedAt": FieldValue.serverTimestamp()
        ], merge: true)
    }

    private func publishAutoAcceptPreference() {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else { return }
        db.collection("drivers").document(uid).setData([
            "autoAcceptQueuedRides": autoAcceptQueuedRides,
            "updatedAt": FieldValue.serverTimestamp()
        ], merge: true)
    }

    private func updateDriverPresence(online: Bool) {
        let location = lastLocation.map {
            RydrBackendService.DriverPresenceLocation(
                lat: $0.coordinate.latitude,
                lng: $0.coordinate.longitude,
                speed: $0.speed,
                course: $0.course
            )
        }
        let request = RydrBackendService.DriverPresenceRequest(
            online: online,
            selectedRideTypes: Array(selectedRideTypes).sorted(),
            location: location
        )
        Task { [weak self] in
            do {
                _ = try await RydrBackendService.updateDriverPresence(request)
            } catch {
                await MainActor.run {
                    guard let self else { return }
                    if online {
                        if let access = (error as NSError).userInfo["drivingAccess"] as? DriverDrivingAccess { self.drivingAccessNotice = access }
                        self.statusMessage = "Could not go online: \(error.localizedDescription)"
                        self.isOnline = false
                        self.isSearchingForRides = false
                        self.stopPushingDriverPresence()
                        self.stopRequestListener()
                        self.pendingRequests = []
                    } else {
                        // Do not leave the dashboard claiming the driver is
                        // offline when the backend did not accept that change.
                        // Restore online presence until the driver retries.
                        self.isOnline = true
                        self.resumeStandbyIfWaiting(
                            statusMessage: "Could not go offline: \(error.localizedDescription). You are still online; try again."
                        )
                        self.startPushingDriverPresence()
                        self.startRequestListener()
                    }
                }
            }
        }
    }

    private func resolvedDriverDisplayName(authUser: User? = RydrWorkspace.auth.currentUser) -> String {
        let trimmed = driverDisplayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, trimmed != "Rydr Driver" { return trimmed }
        return Self.publicDisplayName(from: [:], authUser: authUser)
    }

    private static func publicDisplayName(from data: [String: Any], authUser: User?) -> String {
        let first = (data["firstName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let last = (data["lastName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let combined = [first, last].filter { !$0.isEmpty }.joined(separator: " ")
        if !combined.isEmpty { return combined }

        if let displayName = data["displayName"] as? String {
            let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, trimmed != "Rydr Driver" { return trimmed }
        }

        if let authName = authUser?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !authName.isEmpty,
           authName != "Rydr Driver" {
            return authName
        }

        if let emailPrefix = authUser?.email?.split(separator: "@").first, !emailPrefix.isEmpty {
            return String(emailPrefix)
        }

        return "Rydr Driver"
    }

    private static func firstNameOnly(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Rydr Driver" }
        return trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? trimmed
    }

    private func publicVehicleSummary() -> String {
        let selected = selectedRideTypes.sorted().first
        return selected ?? "Rydr vehicle"
    }

    private func roundedCoordinate(_ value: CLLocationDegrees) -> Double {
        (value * 1000).rounded() / 1000
    }

    /// `vehicle.year` is written by the `submitVehicleVin` Cloud Function as
    /// NHTSA's decoded `modelYear`, a number — not the String the old
    /// manual-entry form used to write. Handles both so eligibility/summary
    /// text keep working regardless of which form wrote the record.
    private static func vehicleYearString(_ raw: Any?) -> String {
        if let year = raw as? String { return year }
        if let year = raw as? Int { return String(year) }
        if let year = raw as? NSNumber { return year.stringValue }
        return ""
    }

    private func applyVehicleEligibility(from data: [String: Any]) {
        let saved = data["savedVehicles"] as? [String: [String: Any]] ?? [:]
        savedVehicles = saved.map { SavedDriverVehicle(id: $0.key, data: $0.value) }.sorted { $0.id < $1.id }
        currentVehicleVin = (data["vehicle"] as? [String: Any])?["vin"] as? String
        let vehicle = data["vehicle"] as? [String: Any]

        // Vehicle Library System fields, written server-side by the
        // `submitVehicleVin` Cloud Function (see VehicleLibraryClient.swift /
        // VehicleInfoView.swift). Mirrored here so they can be republished
        // onto publicDriverProfiles/{uid} for the rider app.
        vehicleImageURL = vehicle?["imageUrl"] as? String
        vehicleColor = vehicle?["color"] as? String
        if let vehicle {
            let make = vehicle["make"] as? String ?? ""
            let model = vehicle["model"] as? String ?? ""
            let year = Self.vehicleYearString(vehicle["year"])
            let summary = [year, make, model].filter { !$0.isEmpty }.joined(separator: " ")
            vehicleSummaryText = summary.isEmpty ? nil : summary
            vehiclePlateText = vehicle["plate"] as? String
            let trim = vehicle["trim"] as? String
            let bodyStyle = vehicle["bodyStyle"] as? String
            vehicleDetailText = [trim, bodyStyle].compactMap { value in
                guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
                return value
            }.joined(separator: " ")
            if vehicleDetailText?.isEmpty == true {
                vehicleDetailText = nil
            }
        } else {
            vehicleSummaryText = nil
            vehicleDetailText = nil
            vehiclePlateText = nil
        }
        insuranceStatus = data["insuranceStatus"] as? String ?? "missing"
        registrationStatus = data["registrationStatus"] as? String ?? "missing"

        let storedQualifiedRideTypes = data["qualifiedRideTypes"] as? [String]
            ?? data["supportedRideTypes"] as? [String]
            ?? (data["vehicleEligibility"] as? [String: Any])?["rideTypes"] as? [String]
        let computedRideTypes = normalizeRideTypes(storedQualifiedRideTypes ?? [])
        eligibleRideTypes = computedRideTypes
        applyLegacyStoredRatesIfNeeded(data["tierRates"] as? [String: Any])
        let storedSelectedRideTypes = normalizeRideTypes(data["selectedRideTypes"] as? [String] ?? [])
        if selectedRideTypes.isEmpty, !storedSelectedRideTypes.isEmpty {
            selectedRideTypes = Set(storedSelectedRideTypes).intersection(Set(computedRideTypes))
        } else {
            selectedRideTypes = selectedRideTypes.intersection(Set(computedRideTypes))
        }
        if selectedRideTypes.isEmpty {
            selectedRideTypes = Set(computedRideTypes)
        }
        ensureDefaultRates(for: computedRideTypes)
    }

    private func normalizeRideTypes(_ rideTypes: [String]) -> [String] {
        RydrRideTierCatalog.normalizedRideTypes(rideTypes)
    }

    private func ensureDefaultRates(for rideTypes: [String]) {
        for rideType in rideTypes where tierRates[rideType] == nil {
            tierRates[rideType] = .empty
        }
    }

    /// One-time compatibility fallback for an account that has not yet loaded
    /// its backend-owned card. It never overwrites a cached or backend value.
    private func applyLegacyStoredRatesIfNeeded(_ rawRates: [String: Any]?) {
        guard let rawRates else { return }
        var didLoadRate = false
        for rideType in DriverDashboardVM.availableRideTypes where tierRates[rideType] == nil {
            let key = RydrRideTierCatalog.canonicalRideType(rideType)
            let raw = rawRates[key] as? [String: Any] ?? rawRates[rideType] as? [String: Any]
            guard let raw else { continue }
            didLoadRate = true
            tierRates[rideType] = DriverRateSetting(
                minimumFare: max(0, Self.doubleValue(raw["minimumFare"]) ?? 0),
                perMile: max(0, Self.doubleValue(raw["perMile"]) ?? 0),
                perMinute: max(0, Self.doubleValue(raw["perMinute"]) ?? 0),
                useSuggestedPricing: raw["useSuggestedPricing"] as? Bool ?? false
            )
        }
        if didLoadRate { hasSavedRateSettings = true }
    }

    private func rideFilterPayload() -> [String: Any] {
        var payload: [String: Any] = [
            "workZoneEnabled": rideFilterPreferences.workZoneEnabled,
            "workZoneRadiusMiles": rideFilterPreferences.effectivePickupMiles,
            "destinationModeEnabled": rideFilterPreferences.hasDestinationFilter,
            "destinationText": rideFilterPreferences.destinationText,
            "destinationCorridorMiles": rideFilterPreferences.destinationCorridor.miles,
            "prioritizeLongerRides": rideFilterPreferences.prioritizeLongerRides,
            "prioritizeShorterRides": rideFilterPreferences.prioritizeShorterRides,
            "showPremiumFirst": rideFilterPreferences.showPremiumFirst && hasPremiumRideEligibility
        ]

        if let destination = rideFilterPreferences.destinationCoordinate {
            payload["destinationCoordinate"] = [
                "lat": destination.latitude,
                "lng": destination.longitude
            ]
            payload["destinationGeoPoint"] = GeoPoint(latitude: destination.latitude, longitude: destination.longitude)
        }

        return payload
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let double = value as? Double { return double }
        if let int = value as? Int { return Double(int) }
        if let number = value as? NSNumber { return number.doubleValue }
        return nil
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let int = value as? Int { return int }
        if let number = value as? NSNumber { return number.intValue }
        if let double = value as? Double { return Int(double) }
        return nil
    }

    private func updateActiveRideLocation(_ location: CLLocation) {
        guard let ride = activeRide else { return }
        recordTripTelemetryIfNeeded(ride: ride, location: location)
    }

    private func recordTripTelemetryIfNeeded(ride: DriverActiveRide, location: CLLocation) {
        guard RydrWorkspace.auth.currentUser != nil else { return }

        let now = Date()
        let movedMeters = lastTripTelemetryLocation?.distance(from: location) ?? .greatestFiniteMagnitude
        if let lastTripTelemetryAt, now.timeIntervalSince(lastTripTelemetryAt) < 30, movedMeters < 100 {
            return
        }

        lastTripTelemetryAt = now
        lastTripTelemetryLocation = location

        let payload = RydrBackendService.RideTelemetryRequest(
            eventId: UUID().uuidString,
            lat: location.coordinate.latitude,
            lng: location.coordinate.longitude,
            speed: location.speed,
            course: location.course,
            horizontalAccuracy: location.horizontalAccuracy
        )
        Task {
            do {
                try await RydrBackendService.recordRideTelemetry(rideId: ride.id, body: payload)
            } catch {
                if (error as NSError).code == 409 {
                    await MainActor.run { self.reconcileActiveRide(rideId: ride.id) }
                } else { RydrCrashReporter.record(error, context: "record_trip_telemetry") }
            }
        }
    }

    private static func driverMessage(for status: String) -> String {
        switch status {
        case "enRouteToPickup", "navigatingToPickup": return "Navigation started. Head to pickup."
        case "arrived", "arrivedAtPickup", "waitingForRider": return "Waiting for rider. They have been notified that you arrived."
        case "navigatingToStop": return "Trip started. Navigate to the added stop."
        case "arrivedAtStop", "waitingAtStop": return "Waiting at stop. Paid wait time is active."
        case "inProgress", "navigatingToDropoff": return "Trip started. Navigate to drop-off."
        case "completed": return "Ride completed. You are ready for the next request."
        default: return "Ride updated."
        }
    }
}

// MARK: - Main Dashboard

private struct DashboardLayoutMetrics {
    let size: CGSize

    var compactHeight: Bool { size.height < 760 }
    var narrowWidth: Bool { size.width < 380 }

    var horizontalPadding: CGFloat { narrowWidth ? 12 : 16 }
    var bottomDockHeight: CGFloat { compactHeight ? 72 : 78 }
    var bottomDockLift: CGFloat { compactHeight ? 58 : 72 }
    var bottomDockClearance: CGFloat { bottomDockHeight + bottomDockLift + 18 }
    var floatingPanelBottomPadding: CGFloat { bottomDockClearance + (compactHeight ? 8 : 12) }
    var sideButtonSpacing: CGFloat { compactHeight ? 10 : 14 }
    var sideControlsBottomPadding: CGFloat { bottomDockClearance + (compactHeight ? 100 : 124) }
    var recenterButtonBottomPadding: CGFloat { bottomDockClearance + (compactHeight ? 126 : 150) }
    var workZoneControlBottomPadding: CGFloat { bottomDockClearance + 10 }
    var contentBottomPadding: CGFloat { compactHeight ? 8 : 12 }
}

enum MapZoomLevel: CaseIterable {
    case tight
    case normal
    case wide
}

struct DriverDashboardView: View {
    @Environment(\.scenePhase) private var earningsScenePhase
    @State private var earningsClockChange = 0
    @EnvironmentObject var session: DriverSessionManager
    @AppStorage(DriverScheduledDashboardPreference.key) private var showScheduledRidesOnDashboard = DriverScheduledDashboardPreference.defaultValue
    @StateObject private var vm = DriverDashboardVM()
    @State private var mapPosition: MapCameraPosition = .region(DriverMapDefaults.pilotRegion)
    @State private var activeSheet: DriverDashboardSheet?
    @State private var mapZoomLevel: MapZoomLevel = .normal
    var body: some View {
        GeometryReader { proxy in
            let metrics = DashboardLayoutMetrics(size: proxy.size)

            ZStack {
                RydrDriverMapView(
                    position: $mapPosition,
                    filterPreferences: $vm.rideFilterPreferences,
                    driverCoordinate: vm.lastLocation?.coordinate,
                    isOnline: vm.isOnline,
                    pendingRequests: vm.mapRideRequestBlips,
                    scheduledRides: scheduledRidesVisibleOnMap,
                    recenterButtonBottomPadding: metrics.recenterButtonBottomPadding,
                    workZoneControlBottomPadding: metrics.workZoneControlBottomPadding,
                    onZoomToggle: toggleMapZoom,
                    onScheduledRideSelected: vm.selectScheduledMapOpportunity(id:)
                )
                .onReceive(vm.$mapRegion) { newRegion in
                    mapPosition = .region(newRegion)
                }
                .onReceive(session.$canGoOnline) { allowed in
                    vm.canGoOnline = allowed
                }
                .onChange(of: vm.rideFilterPreferences) { _, _ in
                    vm.refreshRideFilters()
                }

                DriverTopBar(
                    vm: vm,
                    buttonSize: metrics.compactHeight ? 40 : 42,
                    isCompact: metrics.compactHeight,
                    onFareInsights: { activeSheet = .fareInsights },
                    onNotifications: { activeSheet = .menu(.notifications) }
                )
                .padding(.horizontal, metrics.horizontalPadding)
                .padding(.top, metrics.compactHeight ? 6 : 8)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)

                if vm.locationPermissionDenied {
                    DriverLocationPermissionBanner()
                        .padding(.horizontal, metrics.horizontalPadding)
                        .padding(.top, metrics.compactHeight ? 62 : 68)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                }

                VStack(spacing: metrics.compactHeight ? 8 : 12) {
                    if let scheduledRide = vm.selectedScheduledMapOpportunity,
                       vm.pendingRequests.isEmpty,
                       vm.activeRide == nil {
                        ScheduledRideDashboardCard(
                            opportunity: scheduledRide,
                            isAccepting: vm.respondingScheduledRideIDs.contains(scheduledRide.id),
                            onAccept: { vm.acceptScheduledMapOpportunity(scheduledRide) },
                            onDismiss: vm.dismissScheduledMapOpportunity
                        )
                    } else {
                        DriverRideWorkPanel(vm: vm) { rideType in
                            activeSheet = .rideType(rideType)
                        }
                    }

                    if vm.isSearchingForRides {
                        OnlineSearchIndicator(demand: vm.demandSnapshot)
                            .padding(.bottom, metrics.contentBottomPadding)
                    }
                }
                .padding(.horizontal, metrics.horizontalPadding)
                .padding(.bottom, metrics.floatingPanelBottomPadding)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)

                VStack(spacing: metrics.sideButtonSpacing) {
                    FloatingCircleButton(systemName: "chart.bar.fill") { activeSheet = .fareInsights }
                    FloatingCircleButton(systemName: "shield.fill") { activeSheet = .menu(.safety) }
                }
                .padding(.trailing, metrics.horizontalPadding - 6)
                .padding(.bottom, metrics.sideControlsBottomPadding)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)

                SideMenuView(vm: vm, isOpen: $vm.showMenu, onSelect: handleMenu(_:))

                if !vm.showMenu {
                    DriverDashboardActionDock(
                        vm: vm,
                        isCompact: metrics.compactHeight || metrics.narrowWidth,
                        onFiltersTapped: { activeSheet = .rideFilters },
                        onRateCardTapped: { openPrimaryRateCard() },
                        onCashHubTapped: { activeSheet = .menu(.community) },
                        onProfileTapped: { activeSheet = .menu(.profile) }
                    )
                    .padding(.horizontal, metrics.horizontalPadding)
                    .padding(.top, 4)
                    .padding(.bottom, metrics.bottomDockLift)
                    .background(Color.clear)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden(true)
        .onAppear {
            vm.startDashboard()
        }
        .task(id: earningsScenePhase == .active ? earningsClockChange : -1) {
            guard earningsScenePhase == .active else { return }
            while !Task.isCancelled {
                let reset = DriverEarningsDay.nextReset(after: Date())
                vm.refreshEarningsSummary()
                do {
                    try await Task.sleep(for: .seconds(max(0, reset.timeIntervalSinceNow)))
                } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in
            earningsClockChange += 1
        }
        .sheet(item: $activeSheet, content: sheetContent(_:))
        .sheet(item: $vm.drivingAccessNotice) { original in DriverDrivingAccessSheet(access: vm.drivingAccessNotice ?? original) }
        .onReceive(NotificationCenter.default.publisher(for: .driverNotificationRouteRequested)) { notification in
            switch notification.userInfo?["target"] as? String {
            case "activeRide": activeSheet = nil
            case "documents": activeSheet = .menu(.documents)
            case "cashHub": activeSheet = .menu(.cashRydrHub)
            case "scheduledRides": activeSheet = .menu(.scheduledRides)
            default: break
            }
        }
        .fullScreenCover(isPresented: Binding(
            get: { vm.activeRide != nil || vm.completedRideForRating != nil || vm.advancingQueue },
            set: { _ in }
        )) {
            if let ride = vm.completedRideForRating {
                DriverEndRideView(
                    ride: ride, isSaving: vm.ratingSaving, saveError: vm.ratingError,
                    hasNextRide: !vm.queuedRideIds.isEmpty || vm.activeRide != nil,
                    onClose: { vm.submitRiderRating(ride: ride, rating: nil, feedback: "", skip: true) },
                    onSubmit: { vm.submitRiderRating(ride: ride, rating: $0, feedback: $1) }
                )
                .id(ride.id)
            } else if vm.advancingQueue && vm.activeRide == nil {
                ProgressView("Getting your next pickup…")
            } else if let ride = vm.activeRide {
                ZStack(alignment: .bottom) {
                    DriverRideInProgressView(
                        ride: ride,
                        currentDriverId: RydrWorkspace.auth.currentUser?.uid ?? "",
                        driverCoordinate: vm.lastLocation?.coordinate,
                        driverSpeedMetersPerSecond: vm.lastLocation?.speed,
                        driverCourseDegrees: vm.lastLocation.flatMap { $0.course >= 0 && $0.courseAccuracy >= 0 && $0.courseAccuracy <= 35 ? $0.course : nil },
                        isUpdatingRide: vm.isUpdatingActiveRide,
                        rideActionError: vm.activeRideActionError,
                        stopRequestsAfterRide: vm.stopRequestsAfterRide,
                        acceptedQueueCount: vm.queuedRideIds.count,
                        onReleaseQueuedRides: vm.releaseQueuedRidesForShift,
                        isUpdatingRequestPreference: vm.isUpdatingRequestPreference,
                        onToggleRequests: vm.toggleRequestsAfterRide,
                        onStartNavigation: vm.startActiveRideNavigation,
                        onArrivedAtPickup: vm.markArrivedAtPickup,
                        onStartRide: vm.startPassengerRide,
                        onArrivedAtStop: vm.markArrivedAtStop,
                        onHeadToDropoff: vm.headToDropoffFromStop,
                        onCompleteRide: vm.completeActiveRide,
                        onPickupPaidWaitStarted: vm.markPickupPaidWaitActive,
                        onCancel: { reason in vm.cancelActiveRide(reason: reason) },
                        onReportIncident: { activeSheet = .menu(.safety) },
                        onRidePreferencesDismissed: { preferences in
                            vm.recordDriverOnlyRidePreferenceNote(ride: ride, preferences: preferences)
                        },
                        onSendMessage: { text in
                            try await vm.sendMessageToRider(ride: ride, text: text)
                        }
                    )

                    if !vm.stopRequestsAfterRide, let request = vm.pendingRequests.first {
                        IncomingRideRequestCard(
                            request: request,
                            driverCoordinate: ride.dropoffCoordinate,
                            rate: vm.rate(for: request.rideType),
                            isResponding: vm.respondingRequestIDs.contains(request.id),
                            responseError: vm.requestErrors[request.id],
                            onAccept: { vm.accept(request) },
                            onDecline: { vm.decline(request) },
                            onTimeout: {
                                if vm.autoAcceptQueuedRides {
                                    vm.accept(request)
                                } else {
                                    vm.miss(request)
                                }
                            }
                        )
                        .padding(.horizontal, 14)
                        .padding(.bottom, 18)
                    }
                }
            }
        }
        .onChange(of: vm.pendingRequests) { _, requests in
            if !requests.isEmpty { vm.dismissScheduledMapOpportunity() }
        }
    }

    private var scheduledRidesVisibleOnMap: [DriverScheduledMapOpportunity] {
        guard showScheduledRidesOnDashboard,
              vm.activeRide == nil,
              vm.pendingRequests.isEmpty else { return [] }
        return Array(vm.scheduledMapOpportunities.prefix(12))
    }

    @ViewBuilder
    private func sheetContent(_ sheet: DriverDashboardSheet) -> some View {
        switch sheet {
        case .fareInsights:
            EarningsHubView(vm: vm)
        case .rideFilters:
            DriverRideFiltersView(
                preferences: $vm.rideFilterPreferences,
                premiumPreferenceAvailable: vm.hasPremiumRideEligibility
            ) {
                activeSheet = nil
                vm.refreshRideFilters()
            }
            .presentationDetents([.medium, .large])
        case .rideType(let rideType):
            RideTypeConfigurationView(
                rideType: rideType,
                isOnline: vm.isOnline,
                isEligible: vm.eligibleRideTypes.contains(rideType),
                isSelected: vm.selectedRideTypes.contains(rideType),
                hasSavedRate: vm.hasSavedRateSettings,
                demandLevel: vm.demandLevel(for: rideType),
                rate: vm.rate(for: rideType),
                suggestedRates: vm.suggestedRate(for: rideType),
                onToggle: { vm.toggleRideType(rideType) },
                onSaveRate: { minimumFare, perMile, perMinute, useSuggestedPricing in
                    vm.saveRate(
                        rideType: rideType,
                        minimumFare: minimumFare,
                        perMile: perMile,
                        perMinute: perMinute,
                        useSuggestedPricing: useSuggestedPricing
                    )
                }
            )
            .presentationDetents([.medium, .large])
        case .menu(let item):
            DrawerDestinationView(item: item, onDismiss: { activeSheet = nil }, vm: vm)
        }
    }

    private func handleMenu(_ item: SideMenuItem) {
        withAnimation(.spring) { vm.showMenu = false }
        switch item {
        case .dashboard:
            activeSheet = nil
        case .fareInsights:
            activeSheet = .fareInsights
        case .logout:
            Task {
                await vm.prepareForLogout()
                session.logout()
            }
        default:
            activeSheet = .menu(item)
        }
    }

    private func recenterDriverMap() {
        let center = vm.lastLocation?.coordinate ?? DriverMapDefaults.pilotCoordinate
        let nextRegion = MKCoordinateRegion(
            center: center,
            span: MKCoordinateSpan(latitudeDelta: 0.08, longitudeDelta: 0.08)
        )
        vm.mapRegion = nextRegion
        withAnimation(.easeInOut(duration: 0.35)) {
            mapPosition = .region(nextRegion)
        }
    }
    private func toggleMapZoom() {
        let all = MapZoomLevel.allCases
        let currentIndex = all.firstIndex(of: mapZoomLevel) ?? 1
        let next = all[(currentIndex + 1) % all.count]
        mapZoomLevel = next

        let center = vm.lastLocation?.coordinate ?? DriverMapDefaults.pilotCoordinate
        let span: MKCoordinateSpan
        switch mapZoomLevel {
        case .tight:
            span = MKCoordinateSpan(latitudeDelta: 0.01, longitudeDelta: 0.01)
        case .normal:
            span = MKCoordinateSpan(latitudeDelta: 0.08, longitudeDelta: 0.08)
        case .wide:
            span = MKCoordinateSpan(latitudeDelta: 0.4, longitudeDelta: 0.4)
        }
        let region = MKCoordinateRegion(center: center, span: span)
        vm.mapRegion = region
        withAnimation(.easeInOut(duration: 0.35)) {
            mapPosition = .region(region)
        }
    }

    private func openPrimaryRateCard() {
        let selected = vm.selectedRideTypes.sorted(by: tierSort).first
        let eligible = vm.eligibleRideTypes.sorted(by: tierSort).first
        activeSheet = .rideType(selected ?? eligible ?? "Rydr Go")
    }

    private func tierSort(_ lhs: String, _ rhs: String) -> Bool {
        let ordered = DriverDashboardVM.availableRideTypes
        return (ordered.firstIndex(of: lhs) ?? ordered.endIndex) < (ordered.firstIndex(of: rhs) ?? ordered.endIndex)
    }
}

private final class DriverCancellationSoundPlayer {
    private var player: AVAudioPlayer?

    func play() {
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.playback, mode: .default, options: [.duckOthers])
            try audioSession.setActive(true)

            if player == nil {
                guard let url = Bundle.main.url(forResource: "ride-cancelled", withExtension: "mp3") else {
                    return
                }
                let audioPlayer = try AVAudioPlayer(contentsOf: url)
                audioPlayer.numberOfLoops = 0
                audioPlayer.prepareToPlay()
                player = audioPlayer
            }

            player?.currentTime = 0
            player?.play()
        } catch {
            player = nil
        }
    }
}

#Preview("Driver Dashboard - SE") {
    DriverDashboardView()
        .environmentObject(DriverSessionManager())
}

#Preview("Driver Dashboard - Standard") {
    DriverDashboardView()
        .environmentObject(DriverSessionManager())
}

#Preview("Driver Dashboard - Pro") {
    DriverDashboardView()
        .environmentObject(DriverSessionManager())
}

#Preview("Driver Dashboard - Pro Max") {
    DriverDashboardView()
        .environmentObject(DriverSessionManager())
}
