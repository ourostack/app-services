import Foundation

/// An experiment, read from the one short file that the app, its server and whoever ends it all share. `server/experiment.ts`
/// says what each part is for.
public struct Experiment: Decodable, Sendable {
    /// One version of the thing being tried. `kind` groups versions that are alike.
    public struct Version: Decodable, Equatable, Sendable {
        public let name: String
        public let kind: String?
        public let words: String?

        public init(name: String, kind: String? = nil, words: String? = nil) { (self.name, self.kind, self.words) = (name, kind, words) }
    }

    public let name: String
    /// The version the others are compared with.
    public let compareWith: String
    public let from: String
    public let to: String
    public let versions: [Version]

    /// What the app counts for a version, such as `try.pooping-lines.throne.tapped`.
    public func counts(_ what: String, for version: String) -> String { "try.\(name).\(version).\(what)" }

    /// Whether it counts on this day, in UTC. The versions keep coming afterwards, until somebody takes the losers out.
    public func isOn(at now: Date) -> Bool { (from...to).contains(now.formatted(.iso8601.year().month().day())) }
}

/// A shuffled pack of versions: each comes once before any comes again, so all get a fair go with the same person. Never the
/// same twice running, and not two of a kind either when there's a choice. Keep it on the phone between goes.
public struct Deck: Codable, Equatable, Sendable {
    public private(set) var left: [String]
    public private(set) var last: String?

    public init(left: [String] = [], last: String? = nil) { (self.left, self.last) = (left, last) }

    /// `random` gives a number from 0 up to 1, and is only changed in tests.
    public mutating func deal(_ versions: [Experiment.Version], random: () -> Double = { .random(in: 0..<1) }) -> Experiment.Version? {
        func find(_ name: String?) -> Experiment.Version? { versions.first { $0.name == name } }
        left.removeAll { find($0) == nil }
        if left.isEmpty {
            left = versions.map(\.name)
            for i in stride(from: left.count - 1, to: 0, by: -1) { left.swapAt(i, Int(random() * Double(i + 1))) }
        }
        let kind = find(last)?.kind
        let next = left.first { $0 != last && (kind == nil || find($0)?.kind != kind) } ?? left.first { $0 != last } ?? left.first
        guard let next else { return nil }
        left.removeAll { $0 == next }
        last = next
        return find(next)
    }
}
