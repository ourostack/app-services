import Foundation
import Synchronization
import Testing
import PostHogKit

@Suite("Sending to PostHog")
struct PostHogSenderTests {
    private final class Sent: Sendable {
        let requests = Mutex<[URLRequest]>([])
        var bodies: [[String: Any]] {
            requests.withLock { $0 }.map { try! JSONSerialization.jsonObject(with: $0.httpBody!) as! [String: Any] }
        }
    }
    private final class Switch: Sendable { let on = Mutex(true) }

    private let sent = Sent()
    private let allowed = Switch()
    private let suite = "posthog-\(UUID().uuidString)"
    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

    private func sender(key: String? = "phc_test", host: String = "https://example.com") -> PostHogSender {
        PostHogSender(
            key: key, host: URL(string: host)!, who: { "example-app" },
            about: { ["app_version": "1.2", "from": "nowhere", "$ip": "203.0.113.7"] },
            isOn: { [allowed] in allowed.on.withLock { $0 } }, keepsIn: (defaults, "kept"),
            transport: { [sent] request in sent.requests.withLock { $0.append(request) } }
        )
    }

    @Test("an event hides the sender's address and place, and makes no profile, whatever the app says")
    func hides() throws {
        for host in ["https://example.com", "https://example.com/"] { sender(host: host).send("opened", ["from": "widget", "ms": 412]) }
        #expect(sent.requests.withLock { $0 }.allSatisfy { $0.url?.absoluteString == "https://example.com/i/v0/e/" && $0.httpMethod == "POST" })
        let body = try #require(sent.bodies.first)
        #expect(body["api_key"] as? String == "phc_test")
        #expect(body["event"] as? String == "opened")
        #expect(body["distinct_id"] as? String == "example-app")
        let properties = try #require(body["properties"] as? NSDictionary)
        #expect(properties == [
            "app_version": "1.2", "from": "widget", "ms": 412,
            "$process_person_profile": false, "$geoip_disable": true, "$ip": "0.0.0.0",
        ] as NSDictionary)
    }

    @Test("nothing is sent or kept without a key, or for somebody who said no")
    func silent() {
        for key in [nil, "", "  "] {
            let none = sender(key: key)
            none.send("opened")
            none.keep("left")
        }
        allowed.on.withLock { $0 = false }
        sender().send("opened")
        sender().keep("left")
        allowed.on.withLock { $0 = true }
        sender().sendKept()
        #expect(sent.bodies.isEmpty)
    }

    @Test("what was kept goes out once after a relaunch, newest 20, and says when it happened")
    func kept() throws {
        for i in 0..<25 { sender().keep("left", ["i": .int(i)]) }
        #expect(sent.bodies.isEmpty)
        let before = Date()
        sender().sendKept()
        sender().sendKept()
        #expect(sent.bodies.map { ($0["properties"] as! [String: Any])["i"] as? Int } == (5..<25).map { $0 })
        let said = try #require(sent.bodies.first?["timestamp"] as? String)
        #expect(try Date(said, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)) <= before)
    }

    @Test("a number that can't be written down loses only its own event")
    func notANumber() {
        sender().keep("left")
        sender().keep("broken", ["ratio": .double(.nan)])
        sender().sendKept()
        #expect(sent.bodies.map { $0["event"] as? String } == ["left"])
    }

    @Test("turning reporting off forgets what was kept")
    func forgets() {
        sender().keep("left")
        allowed.on.withLock { $0 = false }
        sender().sendKept()
        allowed.on.withLock { $0 = true }
        sender().sendKept()
        #expect(sent.bodies.isEmpty)
    }

    @Test("it sends what an app kept before it used this library")
    func older() {
        defaults.set(Data(#"[{"event":"left","properties":{"ok":true,"n":1,"why":"x","s":1.5}}]"#.utf8), forKey: "kept")
        sender().sendKept()
        #expect(sent.bodies.first?["event"] as? String == "left")
        let properties = sent.bodies.first?["properties"] as? [String: Any]
        #expect(properties?["ok"] as? Bool == true)
        #expect(properties?["why"] as? String == "x")
        #expect(properties?["s"] as? Double == 1.5)
    }
}
