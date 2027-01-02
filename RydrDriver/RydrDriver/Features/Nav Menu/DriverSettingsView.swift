import SwiftUI
import FirebaseAuth
import FirebaseFirestore

private enum CashHubDriverBillingStatus: String {
    case active
    case feePending
    case partiallyCollected
    case collected
    case pastDue
    case unknown

    init(rawFirestoreValue: String?) {
        switch rawFirestoreValue {
        case "active": self = .active
        case "feePending", "fee_pending": self = .feePending
        case "partiallyCollected", "partially_collected": self = .partiallyCollected
        case "collected": self = .collected
        case "pastDue", "past_due": self = .pastDue
        default: self = .unknown
        }
    }

    func title(periodLabel: String) -> String {
        switch self {
        case .active: return "Active"
        case .feePending: return "Fee pending"
        case .partiallyCollected: return "Partially collected"
        case .collected: return "Collected for \(periodLabel)"
        case .pastDue: return "Access paused"
        case .unknown: return "Not available"
        }
    }

    var systemImage: String {
        switch self {
        case .active: return "checkmark.seal.fill"
        case .feePending: return "clock.badge.exclamationmark.fill"
        case .partiallyCollected: return "chart.pie.fill"
        case .collected: return "checkmark.circle.fill"
        case .pastDue: return "exclamationmark.lock.fill"
        case .unknown: return "questionmark.circle"
        }
    }

    var color: Color {
        switch self {
        case .active, .collected: return .green
        case .feePending: return .orange
        case .partiallyCollected: return .blue
        case .pastDue: return .red
        case .unknown: return .secondary
        }
    }
}

struct DriverSettingsView: View {
    @ObservedObject var vm: DriverDashboardVM
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(DriverNavigationHandoff.preferenceKey) private var defaultNavigationProvider = DriverNavigationProvider.rydr.rawValue
    @AppStorage(DriverScheduledDashboardPreference.key) private var showScheduledRidesOnDashboard = DriverScheduledDashboardPreference.defaultValue

    @State private var favoriteEnabled: Bool?
    @State private var favoriteSaving = false
    @State private var favoriteError = false
    @State private var showLinkPhoneSheet = false
    @State private var phoneProviderLinked = RydrWorkspace.auth.currentUser?.providerData.contains { $0.providerID == PhoneAuthProviderID } ?? false
    @State private var cashHubTermsAccepted = false
    @State private var cashHubOptedOut = false
    @State private var cashHubAccessStatus = "active"
    @State private var isLoadingCashHubAccess = true
    @State private var isUpdatingCashHubAccess = false
    @State private var showCashHubOptOutConfirmation = false
    @State private var cashHubAccessAlert: CashHubAccessAlert?
    @State private var isLoadingCashHubBilling = false
    @State private var cashHubBillingStatus: CashHubDriverBillingStatus = .active
    @State private var cashHubBillingPeriodLabel = Self.currentCashHubBillingPeriod().label
    @State private var cashHubBillingFeeCents = 499
    @State private var cashHubBillingCollectedCents = 0
    @State private var cashHubBillingRemainingCents = 499

    var body: some View {
        List {
            accountSection
            cashRydrHubSection
            navigationSection
            scheduledRideSection
            queuedRideSection
            driverAppSection
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(backgroundColor.ignoresSafeArea())
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showLinkPhoneSheet) {
            DriverLinkPhoneView { linked in
                if linked { phoneProviderLinked = true }
            }
        }
        .confirmationDialog(
            "Opt out of CashRydr Hub?",
            isPresented: $showCashHubOptOutConfirmation,
            titleVisibility: .visible
        ) {
            Button("Opt Out", role: .destructive) {
                optOutOfCashRydrHub()
            }
            Button("Keep CashRydr Hub", role: .cancel) {}
        } message: {
            Text("Driver access will be turned off and CashRydr Hub will return to the terms screen. You can turn it back on later by accepting the driver terms again.")
        }
        .alert(item: $cashHubAccessAlert) { alert in
            Alert(
                title: Text(alert.title),
                message: Text(alert.message),
                dismissButton: .default(Text("OK"))
            )
        }
        .onAppear {
            loadCashHubAccess()
        }
    }

    /// Accounts created before phone sign-in was wired up only have an email/password
    /// provider on their Firebase Auth account, so phone login can never resolve to
    /// this uid. This lets a driver link their phone once, after which phone login
    /// works the same as it does for accounts created after the fix.
    private var accountSection: some View {
        Section {
            if phoneProviderLinked {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Phone Sign-In")
                            .font(.body.weight(.semibold))
                        Text("Your phone number is linked for sign-in.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.green)
                        .frame(width: 28)
                }
            } else {
                Button {
                    showLinkPhoneSheet = true
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "phone.badge.plus")
                            .foregroundStyle(Styles.rydrGradient)
                            .frame(width: 28)

                        VStack(alignment: .leading, spacing: 3) {
                            Text("Link Phone Number")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(.primary)
                            Text("Enable signing in with your phone number and a text code.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        Spacer(minLength: 12)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        } header: {
            Text("Account")
        }
    }

    private var cashRydrHubSection: some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("CashRydr Hub Driver Access")
                        .font(.body.weight(.semibold))
                    Text(cashHubAccessSubtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } icon: {
                Image(systemName: cashHubDriverAccessActive ? "checkmark.seal.fill" : "xmark.seal")
                    .foregroundStyle(cashHubDriverAccessActive ? Color.green : Color.secondary)
                    .frame(width: 28)
            }

            if cashHubDriverAccessActive || isLoadingCashHubBilling {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(cashHubBillingStatus.title(periodLabel: cashHubBillingPeriodLabel))
                            .font(.body.weight(.semibold))
                        Text(cashHubBillingSubtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } icon: {
                    Image(systemName: cashHubBillingStatus.systemImage)
                        .foregroundStyle(cashHubBillingStatus.color)
                        .frame(width: 28)
                }
            }

            if cashHubDriverAccessActive {
                Button(role: .destructive) {
                    showCashHubOptOutConfirmation = true
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "person.crop.circle.badge.xmark")
                            .frame(width: 28)

                        VStack(alignment: .leading, spacing: 3) {
                            Text(isUpdatingCashHubAccess ? "Updating..." : "Opt Out of CashRydr Hub")
                                .font(.body.weight(.semibold))
                            Text("Turn off driver access and return CashRydr Hub to the terms screen.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        Spacer(minLength: 12)

                        if isUpdatingCashHubAccess {
                            ProgressView()
                        }
                    }
                }
                .disabled(isUpdatingCashHubAccess)
            }
        } header: {
            Text("CashRydr Hub")
        } footer: {
            Text("CashRydr Hub is free for riders. Driver access includes a $4.99 monthly platform fee collected from eligible standard Rydr driver earnings, never from Cash Hub ride payments.")
        }
    }

    private var navigationSection: some View {
        Section {
            ForEach(DriverNavigationProvider.allCases) { provider in
                Button {
                    defaultNavigationProvider = provider.rawValue
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: provider.icon)
                            .foregroundStyle(Styles.rydrGradient)
                            .frame(width: 28)

                        VStack(alignment: .leading, spacing: 3) {
                            Text(provider.title)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(.primary)
                            Text(provider.subtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        Spacer(minLength: 12)

                        if defaultNavigationProvider == provider.rawValue {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(Color.green)
                                .accessibilityHidden(true)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(provider.title), \(defaultNavigationProvider == provider.rawValue ? "selected" : "not selected")")
                .accessibilityHint(provider.subtitle)
            }
        } header: {
            Text("Navigation")
        } footer: {
            Text("Rydr Map is the default in-app driver map. External apps are optional handoffs for turn-by-turn navigation.")
        }
    }

    @MainActor private func updateFavoritePreference(_ value: Bool? = nil) async {
        guard !favoriteSaving else { return }
        favoriteSaving = true
        defer { favoriteSaving = false }
        do {
            favoriteEnabled = try await RydrBackendService.favoritePreference(value)
            favoriteError = false
        } catch { favoriteError = true }
    }

    @ViewBuilder private var queuedRideSection: some View {
        Section {
            Toggle(isOn: Binding(get: { favoriteEnabled ?? false }, set: { value in
                Task { await updateFavoritePreference(value) }
            })) {
                Label("Favorite driver requests", systemImage: "heart.fill")
            }
            .disabled(favoriteSaving || favoriteEnabled == nil)
            .task { await updateFavoritePreference() }
            if favoriteError {
                Button("Couldn’t update preference. Retry") { Task { await updateFavoritePreference() } }
            }
        } footer: {
            Text("Let previous riders see your general availability and request you directly. Your location stays private until a ride is accepted.")
        }
        Section {
            Toggle(isOn: $vm.autoAcceptQueuedRides) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Auto-Accept Queued Rides")
                        .font(.body.weight(.semibold))
                    Text("When a rider selects you during an active trip, add the request to your queue automatically.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } header: {
            Text("Ride Queue")
        } footer: {
            Text("Queued rides wait until your current ride ends. If this is off, you can accept or decline queued requests manually.")
        }
    }

    private var scheduledRideSection: some View {
        Section {
            Toggle(isOn: $showScheduledRidesOnDashboard) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Scheduled Rides on Dashboard")
                        .font(.body.weight(.semibold))
                    Text("Show scheduled pickup pins while you are online and standing by.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } header: {
            Text("Scheduled Rides")
        } footer: {
            Text("Scheduled pins never appear during an active ride or turn-by-turn navigation. The Scheduled Rides menu remains available when this is off.")
        }
    }

    private var driverAppSection: some View {
        Section {
            Label {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Driver App")
                        .font(.body.weight(.semibold))
                    Text("Navigation settings apply only while driving rides.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: "steeringwheel")
                    .foregroundStyle(Styles.rydrGradient)
                    .frame(width: 28)
            }
        } header: {
            Text("About")
        }
    }

    private var backgroundColor: Color {
        colorScheme == .dark ? .black : Color(.systemGroupedBackground)
    }

    private var cashHubDriverAccessActive: Bool {
        cashHubTermsAccepted && !cashHubOptedOut && !["past_due", "review_required", "suspended", "revoked"].contains(cashHubAccessStatus.lowercased())
    }

    private var cashHubAccessSubtitle: String {
        if isLoadingCashHubAccess {
            return "Checking CashRydr Hub access..."
        }
        if cashHubDriverAccessActive {
            return "$4.99 monthly access fee acknowledged. CashRydr Hub driver access is active."
        }
        if cashHubOptedOut {
            return "Opted out. Open CashRydr Hub to review the terms and turn driver access back on."
        }
        return "Not active. Open CashRydr Hub to review the driver terms."
    }

    private var cashHubBillingSubtitle: String {
        if isLoadingCashHubBilling {
            return "Checking \(cashHubBillingPeriodLabel) billing..."
        }

        switch cashHubBillingStatus {
        case .active:
            return "CashRydr Hub access is active. No current monthly fee collection has been recorded for \(cashHubBillingPeriodLabel)."
        case .feePending:
            return "\(formatCents(cashHubBillingFeeCents)) fee pending for \(cashHubBillingPeriodLabel). It will be collected from eligible standard Rydr earnings."
        case .partiallyCollected:
            return "Collected \(formatCents(cashHubBillingCollectedCents)) of \(formatCents(cashHubBillingFeeCents)). Remaining \(formatCents(cashHubBillingRemainingCents))."
        case .collected:
            return "Monthly CashRydr Hub access fee is paid for \(cashHubBillingPeriodLabel)."
        case .pastDue:
            return "CashRydr Hub access is paused. Complete a standard Rydr Dispatch ride to collect the remaining \(formatCents(cashHubBillingRemainingCents)) and restore access. No card will be charged."
        case .unknown:
            return "Billing status is not available right now."
        }
    }

    private func loadCashHubAccess() {
        guard let uid = RydrWorkspace.auth.currentUser?.uid else {
            isLoadingCashHubAccess = false
            return
        }
        isLoadingCashHubAccess = true
        let db = RydrWorkspace.firestore
        db.collection("platformConfig").document("cashRydrHub").getDocument { configSnapshot, _ in
            db.collection("drivers").document(uid).getDocument { snapshot, error in
                DispatchQueue.main.async {
                    isLoadingCashHubAccess = false
                    if let error {
                        cashHubAccessAlert = CashHubAccessAlert(
                            title: "CashRydr Hub",
                            message: error.localizedDescription
                        )
                        return
                    }
                    let config = configSnapshot?.data() ?? [:]
                    let termsAcceptanceEnabled = config["termsAcceptanceEnabled"] as? Bool ?? false
                    let currentTermsVersion = config["cashHubTermsVersion"] as? String ?? "legacy"
                    let data = snapshot?.data() ?? [:]
                    let termsAccepted = data["cashHubTermsAccepted"] as? Bool ?? false
                    let acceptedVersion = data["cashHubTermsVersion"] as? String
                    let acceptedCurrentTerms = acceptedVersion == currentTermsVersion || (acceptedVersion == nil && currentTermsVersion == "legacy")
                    let optedOut = data["cashHubOptedOut"] as? Bool ?? false
                    cashHubAccessStatus = data["cashHubAccessStatus"] as? String ?? "active"
                    cashHubTermsAccepted = termsAcceptanceEnabled && termsAccepted && acceptedCurrentTerms
                    cashHubOptedOut = optedOut
                    if cashHubTermsAccepted && !optedOut {
                        loadCashHubBilling(for: uid)
                    } else {
                        resetCashHubBilling()
                    }
                }
            }
        }
    }

    private func loadCashHubBilling(for uid: String) {
        let period = Self.currentCashHubBillingPeriod()
        cashHubBillingPeriodLabel = period.label
        isLoadingCashHubBilling = true

        RydrWorkspace.firestore.collection("drivers").document(uid)
            .collection("cashHubBilling").document(period.id)
            .getDocument { snapshot, _ in
                DispatchQueue.main.async {
                    isLoadingCashHubBilling = false
                    let data = snapshot?.data() ?? [:]
                    guard snapshot?.exists == true else {
                        cashHubBillingStatus = .active
                        cashHubBillingFeeCents = 499
                        cashHubBillingCollectedCents = 0
                        cashHubBillingRemainingCents = 499
                        return
                    }

                    cashHubBillingStatus = CashHubDriverBillingStatus(rawFirestoreValue: data["status"] as? String)
                    cashHubBillingFeeCents = intValue(data["feeCents"]) ?? 499
                    cashHubBillingCollectedCents = intValue(data["collectedCents"]) ?? 0
                    cashHubBillingRemainingCents = intValue(data["remainingCents"]) ?? max(0, cashHubBillingFeeCents - cashHubBillingCollectedCents)
                }
            }
    }

    private func resetCashHubBilling() {
        isLoadingCashHubBilling = false
        cashHubBillingStatus = .active
        cashHubBillingPeriodLabel = Self.currentCashHubBillingPeriod().label
        cashHubBillingFeeCents = 499
        cashHubBillingCollectedCents = 0
        cashHubBillingRemainingCents = 499
    }

    private func optOutOfCashRydrHub() {
        guard RydrWorkspace.auth.currentUser != nil else {
            cashHubAccessAlert = CashHubAccessAlert(title: "CashRydr Hub", message: "Sign in before changing CashRydr Hub access.")
            return
        }

        isUpdatingCashHubAccess = true
        Task {
            do {
                try await RydrBackendService.optOutOfCashHub()
                await MainActor.run {
                    isUpdatingCashHubAccess = false
                    cashHubTermsAccepted = false
                    cashHubOptedOut = true
                    resetCashHubBilling()
                    cashHubAccessAlert = CashHubAccessAlert(
                        title: "CashRydr Hub",
                        message: "Driver access has been turned off. Any monthly fee already incurred remains payable from eligible Rydr Dispatch earnings."
                    )
                }
            } catch {
                await MainActor.run {
                isUpdatingCashHubAccess = false
                    cashHubAccessAlert = CashHubAccessAlert(title: "CashRydr Hub", message: error.localizedDescription)
                }
            }
        }
    }

    private static func currentCashHubBillingPeriod(from date: Date = Date()) -> (id: String, label: String) {
        let idFormatter = DateFormatter()
        idFormatter.calendar = Calendar(identifier: .gregorian)
        idFormatter.locale = Locale(identifier: "en_US_POSIX")
        idFormatter.dateFormat = "yyyy-MM"

        let labelFormatter = DateFormatter()
        labelFormatter.calendar = Calendar(identifier: .gregorian)
        labelFormatter.locale = Locale(identifier: "en_US_POSIX")
        labelFormatter.dateFormat = "MMMM"

        return (idFormatter.string(from: date), labelFormatter.string(from: date))
    }

    private func formatCents(_ cents: Int) -> String {
        let dollars = Double(cents) / 100.0
        return dollars.formatted(.currency(code: "USD"))
    }

    private func intValue(_ value: Any?) -> Int? {
        if let value = value as? Int { return value }
        if let value = value as? NSNumber { return value.intValue }
        if let value = value as? String { return Int(value) }
        return nil
    }
}

private struct CashHubAccessAlert: Identifiable {
    let id = UUID()
    let title: String
    let message: String
}

// MARK: - Link phone number for sign-in (self-heal for pre-fix accounts)
private struct DriverLinkPhoneView: View {
    var onFinished: (Bool) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var phoneNumber = ""
    @State private var code = ""
    @State private var verificationID: String?
    @State private var sent = false
    @ObservedObject private var sms = DriverSMSRequests.shared
    @State private var isVerifying = false
    @State private var errorMessage = ""

    private func digitsOnly(_ s: String) -> String { s.filter { $0.isNumber } }
    private var sanitizedDigits: String { String(digitsOnly(phoneNumber).prefix(10)) }
    private var isPhoneValid: Bool { sanitizedDigits.count == 10 }
    private var e164Phone: String { "+1" + sanitizedDigits }

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Text("Link your phone number so you can sign in with a text code, not just email and password.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.top, 12)

                HStack(spacing: 8) {
                    Text(verbatim: "+1")
                        .fontWeight(.semibold)
                        .foregroundStyle(Styles.rydrGradient)
                    Divider().frame(height: 20)
                    TextField("Phone number", text: $phoneNumber)
                        .keyboardType(.numberPad)
                        .textContentType(.telephoneNumber)
                        .disabled(sent)
                        .onChange(of: phoneNumber, initial: false) { _, newValue in
                            let digits = String(digitsOnly(newValue).prefix(10))
                            if digits != newValue { phoneNumber = digits }
                        }
                }
                .padding(.vertical, 12)
                .padding(.horizontal, 10)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color(.secondarySystemBackground)))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Styles.rydrGradient, lineWidth: 2))

                if !sent {
                    Button(sms.buttonTitle) { sendCode() }
                        .disabled(!isPhoneValid || !sms.canSend)
                        .buttonStyle(.borderedProminent).tint(.red)
                } else {
                    TextField("6-digit code", text: Binding(
                        get: { code },
                        set: { code = String($0.filter { $0.isNumber }.prefix(6)) }
                    ))
                    .keyboardType(.numberPad)
                    .textFieldStyle(.roundedBorder)

                    Button(sms.isSending ? "Sending…" : sms.canSend ? "Resend Code" : "Resend Code (\(sms.secondsRemaining)s)") { sendCode() }
                        .disabled(!sms.canSend || isVerifying)
                    Button(isVerifying ? "Linking..." : "Link Phone") { verifyAndLink() }
                        .disabled(code.count != 6 || isVerifying || sms.isSending)
                        .buttonStyle(.borderedProminent).tint(.red)
                }

                if !(errorMessage.isEmpty && sms.errorMessage.isEmpty) {
                    Text([errorMessage, sms.errorMessage].filter { !$0.isEmpty }.joined(separator: "\n\n"))
                        .foregroundStyle(.red)
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                }

                Spacer()
            }
            .padding()
            .navigationTitle("Link Phone")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Close") { dismiss() }
                }
            }
        }
    }

    private func sendCode() {
        guard isPhoneValid, !isVerifying else { return }
        sms.send(phone: e164Phone) { session in
            verificationID = session.verificationID
            code = ""
            errorMessage = ""
            sent = true
        }
    }

    private func verifyAndLink() {
        guard !isVerifying, !sms.isSending else { return }
        guard let verificationID, !verificationID.isEmpty else {
            errorMessage = "Verification session is missing. Please resend the code."
            return
        }
        guard let user = RydrWorkspace.auth.currentUser else {
            errorMessage = "You're no longer signed in. Please log in again."
            return
        }

        isVerifying = true
        errorMessage = ""
        let credential = PhoneAuthProvider.provider(auth: RydrWorkspace.auth).credential(
            withVerificationID: verificationID,
            verificationCode: code
        )

        user.link(with: credential) { result, error in
            Task { @MainActor in
                isVerifying = false
                if let error {
                    if let authCode = AuthErrorCode(rawValue: (error as NSError).code),
                       authCode == .credentialAlreadyInUse || authCode == .providerAlreadyLinked {
                        errorMessage = "That phone number is already linked to a different account."
                    } else {
                        errorMessage = "Linking failed: \(error.localizedDescription)"
                    }
                    return
                }

                do {
                    sms.authenticationDidSucceed()
                    try await RydrBackendService.syncAccountIdentity()
                    onFinished(true)
                    dismiss()
                } catch {
                    errorMessage = "Phone verified, but account linking could not be finalized: \(error.localizedDescription)"
                }
            }
        }
    }
}
