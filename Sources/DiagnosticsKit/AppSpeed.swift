import Foundation

/// How long the app took to open and how often it stopped answering, over about a day on one phone, as Apple measured it.
/// Times are in whole milliseconds.
public struct AppSpeed: Equatable, Sendable {
    /// One bar of a MetricKit chart: how many times something took between `from` and `to` milliseconds.
    public struct Bar: Equatable, Sendable {
        public let from: Double
        public let to: Double
        public let count: Int

        public init(from: Double, to: Double, count: Int) { (self.from, self.to, self.count) = (from, to, count) }
    }

    /// The app's version that day, which may not be the one running now.
    public let version: String
    /// When the day it covers began. Apple also hands over days it couldn't deliver sooner, so an app with a switch for its
    /// counts drops a day that began before somebody turned them back on, however late it arrives.
    public let began: Date?
    /// Times opened from nothing until the first frame.
    public let opens: Int
    /// What half the opens were faster than, and the slowest one. Nil when it wasn't opened.
    public let openMedian: Int?
    public let openSlowest: Int?
    /// Times the app stopped answering a touch, and the longest.
    public let freezes: Int
    public let freezeLongest: Int?

    /// Nil when neither happened. `freezes` counts only what lasted a quarter of a second or more, as a person notices.
    public init?(version: String, began: Date? = nil, opens: [Bar], freezes: [Bar]) {
        let opens = opens.filter { $0.count > 0 }.sorted { $0.to < $1.to }
        let freezes = freezes.filter { $0.count > 0 && $0.from >= 250 }
        guard !opens.isEmpty || !freezes.isEmpty else { return nil }
        self.version = version
        self.began = began
        self.opens = opens.reduce(0) { $0 + $1.count }
        self.freezes = freezes.reduce(0) { $0 + $1.count }
        openMedian = Self.middle(of: opens)
        openSlowest = opens.last.map { Self.whole($0.to) }
        freezeLongest = freezes.map(\.to).max().map(Self.whole)
    }

    /// The same numbers by name, for the app's own events.
    public var numbers: [String: Int] {
        var numbers = ["opens": opens, "freezes": freezes]
        numbers["open_ms_median"] = openMedian
        numbers["open_ms_slowest"] = openSlowest
        numbers["freeze_ms_longest"] = freezeLongest
        return numbers
    }

    private static func middle(of bars: [Bar]) -> Int? {
        let half = Double(bars.reduce(0) { $0 + $1.count }) / 2
        var seen = 0.0
        for bar in bars {
            seen += Double(bar.count)
            if seen >= half { return whole((bar.from + bar.to) / 2) }
        }
        return nil
    }

    private static func whole(_ ms: Double) -> Int { ms.isFinite ? Int(min(max(ms.rounded(), 0), 86_400_000)) : 0 }
}
