import CryptoKit
import DeviceCheck
import Foundation
import Synchronization

/// Shows a server that a request comes from the real app on a real phone. Nobody sees it, and it holds a request up for
/// `patience` at most. The server's half is server/attest.ts.
///
/// The phone makes a key once, and Apple says it's our app's. Then it signs each request that matters, with a challenge the
/// server gave out and takes once.
public actor AppProof {
    /// What `X-App-Proof` says when there's no proof. The server lets the request through and counts why. After the word
    /// comes how far it got and what stopped it, such as `failed attest_invalid_key` or `late attest`.
    public enum Without: String, Sendable {
        /// This device can't make one, such as the simulator.
        case unsupported
        /// Apple or our server didn't answer.
        case unavailable
        /// This phone or our server said no.
        case failed
        /// It took longer than `patience`.
        case late
    }

    /// Where on the server the phone asks for a challenge and gives its key.
    public struct Paths: Sendable {
        public var challenge: String
        public var key: String

        public init(challenge: String = "/v1/app/challenge", key: String = "/v1/app/keys") {
            self.challenge = challenge
            self.key = key
        }
    }

    private enum Failure: Error { case unreachable, refused }

    /// What a proof takes, in order. The server knows these names and the ones in `Stopped.reason`.
    private enum Step: String { case challenge, make, attest, keep, sign }

    /// What went wrong, and where.
    private struct Stopped: Error {
        var step: Step
        var cause: any Error

        var keyIsGone: Bool { (cause as? DCError)?.code == .invalidKey }

        var header: String {
            let without: Without = switch cause {
            case Failure.unreachable: .unavailable
            case let error as DCError where error.code == .serverUnavailable: .unavailable
            default: .failed
            }
            return "\(without.rawValue) \(step.rawValue)_\(reason)"
        }

        private var reason: String {
            switch cause {
            case Failure.unreachable: "unreachable"
            case Failure.refused: "refused"
            case let error as DCError:
                switch error.code {
                case .unknownSystemFailure: "unknown_system_failure"
                case .featureUnsupported: "feature_unsupported"
                case .invalidInput: "invalid_input"
                case .invalidKey: "invalid_key"
                case .serverUnavailable: "server_unavailable"
                default: "other"
                }
            default: "other"
            }
        }
    }

    private struct Challenge: Decodable { var challenge: String; var seconds: Double }
    private struct Key: Encodable { var key: String; var challenge: String; var attestation: Data }
    private struct Proof: Encodable { var key: String; var challenge: String; var assertion: Data }

    private static let keyName = "AppProof.key"
    private static let newKeyName = "AppProof.newKey"

    private let base: URL
    private let paths: Paths
    private let session: URLSession
    private let suite: String?
    private let patience: Duration
    private let attester: any AppAttester
    private var held: (challenge: String, until: Date)?
    private var preparing: Task<Void, any Error>?
    /// Proofs still being made after their request went without.
    private var overdue: Set<UUID> = []
    private var making: Set<UUID> = []
    /// Proofs that have their key and challenge, and only need the phone to sign.
    private var signing: Set<UUID> = []
    /// What getting ready is waiting for.
    private var step = Step.challenge
    /// Once Apple or the server refuses a key, another would go the same way, so it waits for the next launch.
    /// Until then, each request says what that was.
    private var refused: Stopped?
    /// Goes up when the key is forgotten, so one still being made isn't kept for whoever comes next.
    private var turn = 0

    public init(base: URL, paths: Paths = Paths(), session: URLSession = .shared, suite: String? = nil, patience: Duration = .seconds(1.5)) {
        self.init(base: base, paths: paths, session: session, suite: suite, patience: patience, attester: SystemAppAttester())
    }

    init(base: URL, paths: Paths = Paths(), session: URLSession, suite: String?, patience: Duration, attester: any AppAttester) {
        self.base = base
        self.paths = paths
        self.session = session
        self.suite = suite
        self.patience = patience
        self.attester = attester
    }

    private var defaults: UserDefaults { suite.flatMap(UserDefaults.init(suiteName:)) ?? .standard }

    /// Gets a key and a challenge ready, so the next proof is quick. Call it when somebody might be about to sign in.
    public func prepare() async {
        guard attester.isSupported else { return }
        try? await getReady()
    }

    /// What to send as `X-App-Proof` with this request.
    public nonisolated func proof(method: String, path: String, body: Data) async -> String {
        guard attester.isSupported else { return Without.unsupported.rawValue }
        // One slow answer is enough of a wait. Until it comes, the rest go without at once.
        if let late = await stillLate { return late }
        let id = UUID()
        // A task group would wait for the slow one, so whichever is first answers.
        return await withCheckedContinuation { continuation in
            let first = First(continuation)
            Task { first.answer(await self.make(id, method: method, path: path, body: body)) }
            Task {
                try? await Task.sleep(for: patience)
                if first.answer(await self.late(id)) { await self.isOverdue(id) }
            }
        }
    }

    /// Call it with the `X-App-Proof` a response carries. `unknown` means the server no longer has this key.
    public func heard(_ answer: String) {
        guard answer == "unknown" else { return }
        forget()
        Task { await prepare() }
    }

    /// Somebody signed out. The next person gets their own key.
    public func startOver() async {
        forget()
        await prepare()
    }

    private func forget() {
        turn += 1
        defaults.removeObject(forKey: Self.keyName)
        defaults.removeObject(forKey: Self.newKeyName)
    }

    private func late(_ id: UUID) -> String { "\(Without.late.rawValue) \((signing.contains(id) ? .sign : step).rawValue)" }

    private var stillLate: String? { overdue.first.map(late) }

    private func isOverdue(_ id: UUID) {
        if making.contains(id) { overdue.insert(id) }
    }

    private func make(_ id: UUID, method: String, path: String, body: Data) async -> String {
        making.insert(id)
        defer {
            making.remove(id)
            signing.remove(id)
            overdue.remove(id)
        }
        return await sign(id, method: method, path: path, body: body)
    }

    private func sign(_ id: UUID, method: String, path: String, body: Data) async -> String {
        do {
            let bodyHash = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
            let end = [method, path, bodyHash].joined(separator: "\n")
            let proof: Proof
            do {
                proof = try await signed(id, end)
            } catch let stopped as Stopped where stopped.keyIsGone {
                // Keys don't move to a new phone, but what we remember about them does.
                forget()
                proof = try await signed(id, end)
            }
            Task { await prepare() }
            return try JSONEncoder().encode(proof).base64EncodedString()
        } catch {
            return (error as? Stopped ?? Stopped(step: .sign, cause: error)).header
        }
    }

    private func signed(_ id: UUID, _ end: String) async throws -> Proof {
        let (key, challenge) = try await take()
        signing.insert(id)
        defer { signing.remove(id) }
        do {
            let assertion = try await attester.sign(key, hash: Data(SHA256.hash(data: Data("\(challenge)\n\(end)".utf8))))
            return Proof(key: key, challenge: challenge, assertion: assertion)
        } catch {
            throw Stopped(step: .sign, cause: error)
        }
    }

    /// The key, and a challenge nobody else gets.
    private func take() async throws -> (key: String, challenge: String) {
        while true {
            if let ready {
                held = nil
                return ready
            }
            try await getReady()
        }
    }

    private var ready: (key: String, challenge: String)? {
        guard let key = defaults.string(forKey: Self.keyName), let held, held.until > .now else { return nil }
        return (key, held.challenge)
    }

    /// One at a time, so two callers never make two keys. It looks again after waiting, because the key can be forgotten
    /// meanwhile.
    private func getReady() async throws {
        while ready == nil {
            if let preparing {
                try await preparing.value
                continue
            }
            let task = Task {
                defer { preparing = nil }
                do {
                    if defaults.string(forKey: Self.keyName) == nil { try await register() }
                    if held.map({ $0.until <= .now }) ?? true { held = try await challenge() }
                } catch {
                    throw error as? Stopped ?? Stopped(step: step, cause: error)
                }
            }
            preparing = task
            try await task.value
        }
    }

    private func register() async throws {
        if let refused { throw refused }
        let turn = turn
        let challenge = try await challenge().challenge
        let remembered = defaults.string(forKey: Self.newKeyName)
        do {
            let key: String
            if let remembered {
                key = remembered
            } else {
                step = .make
                key = try await attester.makeKey()
                guard turn == self.turn else { return }
                defaults.set(key, forKey: Self.newKeyName)
            }
            step = .attest
            let attestation = try await attester.attest(key, hash: Data(SHA256.hash(data: Data(challenge.utf8))))
            step = .keep
            _ = try await post(paths.key, Key(key: key, challenge: challenge, attestation: attestation))
            guard turn == self.turn else { return }
            defaults.set(key, forKey: Self.keyName)
            defaults.removeObject(forKey: Self.newKeyName)
        } catch let error as DCError where error.code == .serverUnavailable {
            // Apple asks for the same key again later.
            throw error
        } catch {
            // Apple attests a key once, so this one is spent.
            defaults.removeObject(forKey: Self.newKeyName)
            // One we remember may have been made on another phone, which says nothing about the next.
            let moved = remembered != nil && (error as? DCError)?.code == .invalidKey
            if case Failure.unreachable = error {} else if !moved { refused = Stopped(step: step, cause: error) }
            throw error
        }
    }

    private func challenge() async throws -> (challenge: String, until: Date) {
        step = .challenge
        let sent = Date.now
        let data = try await post(paths.challenge, Optional<Key>.none)
        guard let answer = try? JSONDecoder().decode(Challenge.self, from: data) else { throw Failure.unreachable }
        // A minute early, so it can't run out on the way.
        return (answer.challenge, sent.addingTimeInterval(answer.seconds - 60))
    }

    private func post(_ path: String, _ body: Key?) async throws -> Data {
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        if let body {
            request.httpBody = try JSONEncoder().encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        guard let (data, response) = try? await session.data(for: request), let status = (response as? HTTPURLResponse)?.statusCode else { throw Failure.unreachable }
        switch status {
        case 200..<300: return data
        case 400: throw Failure.refused
        default: throw Failure.unreachable
        }
    }
}

/// Gives a continuation the first answer and drops the rest. Says whether this was the first.
private final class First: Sendable {
    private let waiting: Mutex<CheckedContinuation<String, Never>?>

    init(_ continuation: CheckedContinuation<String, Never>) { waiting = Mutex(continuation) }

    @discardableResult func answer(_ value: String) -> Bool {
        let first = waiting.withLock { waiting in
            defer { waiting = nil }
            return waiting
        }
        first?.resume(returning: value)
        return first != nil
    }
}
