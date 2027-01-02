import Foundation
import Testing
import DiagnosticsKit

@Suite("How fast the app opens")
struct AppSpeedTests {
    @Test("it says the middle and the slowest open, and the longest freeze")
    func numbers() throws {
        let speed = try #require(AppSpeed(
            version: "1.2",
            opens: [.init(from: 900, to: 1000, count: 1), .init(from: 200, to: 210, count: 2), .init(from: 300, to: 310, count: 2)],
            freezes: [.init(from: 200, to: 250, count: 9), .init(from: 300, to: 400, count: 2), .init(from: 2000, to: 2100, count: 1)]
        ))
        #expect(speed.numbers == ["opens": 5, "open_ms_median": 305, "open_ms_slowest": 1000, "freezes": 3, "freeze_ms_longest": 2100])
    }

    @Test("a day with opens and no freezes leaves the longest freeze out, and an empty day says nothing")
    func quiet() {
        #expect(AppSpeed(version: "1.2", opens: [.init(from: 200, to: 210, count: 1)], freezes: [])?.numbers == ["opens": 1, "open_ms_median": 205, "open_ms_slowest": 210, "freezes": 0])
        #expect(AppSpeed(version: "1.2", opens: [.init(from: 200, to: 210, count: 0)], freezes: [.init(from: 10, to: 90, count: 4)]) == nil)
    }

    @Test("it says when its day began, which the numbers leave out")
    func began() {
        let day = Date(timeIntervalSince1970: 1_700_000_000)
        let speed = AppSpeed(version: "1.2", began: day, opens: [.init(from: 200, to: 210, count: 1)], freezes: [])
        #expect(speed?.began == day)
        #expect(speed?.numbers.count == 4)
    }
}
