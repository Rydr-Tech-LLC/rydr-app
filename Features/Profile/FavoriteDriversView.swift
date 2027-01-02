import SwiftUI
import CoreLocation

struct FavoriteDriver: Identifiable, Decodable {
    let id: String
    let name: String
    let vehicle: String
    let photo: String?
    let rating: Double
    let status: String
    let rideTypes: [String]

    var canBook: Bool { !rideTypes.isEmpty && ["nearby", "finishing"].contains(status) }
    var availability: (String, Color) {
        switch status {
        case "nearby": ("Online · In your area", .green)
        case "finishing": ("Finishing a ride nearby", .orange)
        case "busy": ("On a ride", .orange)
        case "outside": ("Online · Outside your area", .blue)
        case "unknown": ("Online · Area unavailable", .secondary)
        default: ("Offline", .secondary)
        }
    }
}

struct FavoriteDriversView: View {
    @Environment(\.scenePhase) private var phase
    @EnvironmentObject private var session: UserSessionManager
    @EnvironmentObject private var rideManager: RideManager
    @StateObject private var location = LocationManager()
    @State private var drivers: [FavoriteDriver] = []
    @State private var removing: FavoriteDriver?
    @State private var loaded = false
    @State private var failure: String?
    @State private var requestID = UUID()
    private let service = FirestoreRideService()

    var body: some View {
        List {
            Section {
                if !loaded {
                    ProgressView("Checking availability…")
                } else if let failure {
                    Text(failure).foregroundStyle(.secondary)
                    Button("Try again") { Task { await refresh() } }
                } else if drivers.isEmpty {
                    ContentUnavailableView("No favorites yet", systemImage: "heart",
                        description: Text("Tap the heart after a ride to save a driver here."))
                } else {
                    ForEach(drivers) { driver in
                        VStack(alignment: .leading, spacing: 12) {
                            HStack(spacing: 12) {
                                AsyncImage(url: driver.photo.flatMap(URL.init(string:))) { image in
                                    image.resizable().scaledToFill()
                                } placeholder: {
                                    Image(systemName: "person.fill").foregroundStyle(.secondary)
                                }
                                .frame(width: 48, height: 48).background(.quaternary, in: Circle()).clipShape(Circle())
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(driver.name).font(.headline)
                                        Label(String(format: "%.2f", driver.rating), systemImage: "star.fill")
                                            .font(.caption.bold()).foregroundStyle(.secondary)
                                    }
                                    Text(driver.vehicle).font(.caption).foregroundStyle(.secondary)
                                    Label(driver.availability.0, systemImage: "circle.fill")
                                        .font(.caption.bold()).foregroundStyle(driver.availability.1)
                                }
                                Spacer()
                                Button { removing = driver } label: {
                                    Image(systemName: "heart.fill").foregroundStyle(.red).frame(width: 44, height: 44)
                                }.buttonStyle(.borderless).accessibilityLabel("Remove \(driver.name) from favorites")
                            }
                            if driver.canBook, let type = driver.rideTypes.first, session.hasRiderAccess {
                                NavigationLink {
                                    BookingView(rideType: type, userName: session.userName, favorite: driver)
                                } label: {
                                    Text("Book with \(driver.name)").font(.subheadline.bold())
                                        .frame(maxWidth: .infinity, minHeight: 42)
                                        .background(Styles.rydrGradient, in: Capsule()).foregroundStyle(.white)
                                }
                                .disabled(rideManager.currentRide != nil || rideManager.state == .awaitingDriver)
                            }
                        }
                        .padding(.vertical, 6)
                    }
                }
            } header: {
                if loaded && failure == nil {
                    Text("\(drivers.count) of 10 saved · \(drivers.filter(\.canBook).count) nearby")
                }
            } footer: {
                Text("Availability updates every 30 seconds. We check your pickup again before booking. Drivers see that you saved them when you request them here.")
            }
        }
        .navigationTitle("Favorite Drivers")
        .onAppear { location.requestIfNeeded() }
        .refreshable { await refresh() }
        .task(id: phase == .active ? (location.lastLocation == nil ? 1 : 2) : 0) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
        .alert("Remove favorite?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { driver in
            Button("Remove", role: .destructive) { Task { await refresh(remove: driver.id) } }
            Button("Cancel", role: .cancel) {}
        } message: { driver in Text("\(driver.name) will no longer appear in your favorites.") }
    }

    @MainActor private func refresh(remove: String? = nil) async {
        let id = UUID()
        requestID = id
        do {
            let results = try await service.favoriteDrivers(location: location.lastLocation?.coordinate, remove: remove)
            guard id == requestID, !Task.isCancelled else { return }
            drivers = results.sorted { a, b in
                if a.canBook != b.canBook { return a.canBook }
                if (a.status == "nearby") != (b.status == "nearby") { return a.status == "nearby" }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
            failure = nil
        } catch {
            guard id == requestID, !Task.isCancelled else { return }
            failure = "Couldn’t refresh favorite drivers. Check your connection and try again."
        }
        loaded = true
    }
}
