import Foundation

/// Sends an app's own events straight to PostHog, without PostHog's SDK. No event carries the sender's address or place,
/// and PostHog makes no profile of a person from one.
///
/// Every copy made without a `key` sends and keeps nothing, so leave it out of test builds, and out of any build that
/// promised not to report. An app about something private doesn't use this at all: its server sends daily totals with
/// `sendShared`.
///
/// ```swift
/// let posthog = PostHogSender(key: isPublished ? key : nil, who: { "example-app" }, about: { ["app_version": "1.2"] })
/// posthog.send("example_opened", ["from": "widget"])
/// ```
public final class PostHogSender: Sendable {
    public static let defaultHost = URL(string: "https://us.i.posthog.com")!

    private let key: String?
    private let host: URL
    private let who: @Sendable () -> String
    private let about: @Sendable () -> [String: EventValue]
    private let isOn: @Sendable () -> Bool
    private let kept: Kept?
    private let transport: @Sendable (URLRequest) -> Void

    /// - Parameters:
    ///   - key: PostHog's project key, which is public. Nothing is sent without one.
    ///   - who: The ID each event is sent under. The same one for every copy of the app means nobody can be told apart.
    ///   - about: What every event says, such as the app's version. An event's own properties win over these.
    ///   - isOn: Whether this person lets the app report. It's asked before every event.
    ///   - keepsIn: Where `keep` puts events until `sendKept`, and under which name.
    ///   - transport: Sends one request. Give your own when sending needs background time.
    public init(
        key: String?,
        host: URL = PostHogSender.defaultHost,
        who: @escaping @Sendable () -> String,
        about: @escaping @Sendable () -> [String: EventValue] = { [:] },
        isOn: @escaping @Sendable () -> Bool = { true },
        keepsIn: (defaults: UserDefaults, name: String)? = nil,
        transport: @escaping @Sendable (URLRequest) -> Void = PostHogSender.sendInBackground
    ) {
        let key = key?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.key = key.isEmpty ? nil : key
        self.host = host
        self.who = who
        self.about = about
        self.isOn = isOn
        self.kept = keepsIn.map { Kept(defaults: $0.defaults, name: $0.name) }
        self.transport = transport
    }

    /// Whether an event would go out now.
    public var isSending: Bool { key != nil && isOn() }

    /// Sends one event now. One that can't get there is lost: what it says isn't worth a retry.
    public func send(_ event: String, _ properties: [String: EventValue] = [:]) {
        send(KeptEvent(event: event, properties: properties, at: Date()))
    }

    /// Keeps an event for `sendKept`, for a moment when nothing can be sent, such as iOS putting the app to sleep.
    /// It holds the newest 20, and each says when it happened.
    public func keep(_ event: String, _ properties: [String: EventValue] = [:]) {
        guard isSending else { return }
        kept?.add(KeptEvent(event: event, properties: properties, at: Date()))
    }

    /// Sends what `keep` kept, once. Call it at launch and on coming back to the app. Once somebody has turned reporting
    /// off, it forgets them instead.
    public func sendKept() {
        kept?.takeAll().forEach(send)
    }

    /// The transport unless the app gives its own.
    public static let sendInBackground: @Sendable (URLRequest) -> Void = { request in
        Task.detached(priority: .utility) { _ = try? await URLSession.shared.data(for: request) }
    }

    private func send(_ event: KeptEvent) {
        guard let key, isOn() else { return }
        var properties = about().merging(event.properties) { _, own in own }
        properties["$process_person_profile"] = false
        properties["$geoip_disable"] = true
        // PostHog stores the sender's address with any event that names none. Empty or null counts as none.
        properties["$ip"] = "0.0.0.0"
        let payload = Payload(
            apiKey: key, event: event.event, who: who(), properties: properties,
            timestamp: (event.at ?? Date()).formatted(.iso8601.year().month().day().time(includingFractionalSeconds: true))
        )
        guard let body = try? JSONEncoder().encode(payload) else { return }
        var request = URLRequest(url: host.appending(path: "i/v0/e/"))
        request.httpMethod = "POST"
        request.httpBody = body
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        transport(request)
    }
}

/// The events waiting in the app's own settings.
private final class Kept: @unchecked Sendable {
    private let defaults: UserDefaults
    private let name: String
    private let lock = NSLock()

    init(defaults: UserDefaults, name: String) { (self.defaults, self.name) = (defaults, name) }

    func add(_ event: KeptEvent) {
        lock.withLock {
            // A number that isn't one, such as 0/0, can't be written down. Without this it would take the others with it.
            guard let data = try? JSONEncoder().encode(Array((read() + [event]).suffix(20))) else { return }
            defaults.set(data, forKey: name)
        }
    }

    func takeAll() -> [KeptEvent] {
        lock.withLock {
            defer { defaults.removeObject(forKey: name) }
            return read()
        }
    }

    private func read() -> [KeptEvent] {
        defaults.data(forKey: name).flatMap { try? JSONDecoder().decode([KeptEvent].self, from: $0) } ?? []
    }
}
