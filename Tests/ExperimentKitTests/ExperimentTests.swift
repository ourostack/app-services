import ExperimentKit
import Foundation
import Testing

struct ExperimentTests {
    private struct Case: Decodable {
        let name: String
        let versions: [Experiment.Version]
        let random: [Double]
        let start: Deck?
        let dealt: [String]
    }

    /// The server's tests deal the same cases, so a phone and a website give people the same fair go.
    @Test func dealsLikeTheServer() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../server/test/deals.json")
        for one in try JSONDecoder().decode([Case].self, from: Data(contentsOf: file)) {
            var (deck, at) = (one.start ?? Deck(), 0)
            let dealt = one.dealt.map { _ in
                deck.deal(one.versions) { defer { at += 1 }; return one.random[at % one.random.count] }?.name
            }
            #expect(dealt == one.dealt, "\(one.name)")
        }
    }

    @Test func nothingToDealGivesNothing() {
        var deck = Deck()
        #expect(deck.deal([]) == nil)
    }

    @Test func countsUnderTheNamesTheServerTakes() throws {
        let file = #"{"name":"nudge","question":"?","guess":"!","shown":"shown","decides":"tapped","guards":{},"compareWith":"a","from":"2027-01-02","to":"2027-04-02","versions":[{"name":"a","words":"A?"}]}"#
        let nudge = try JSONDecoder().decode(Experiment.self, from: Data(file.utf8))
        #expect(nudge.counts("tapped", for: "a") == "try.nudge.a.tapped")
        func on(_ day: String) throws -> Bool { nudge.isOn(at: try Date("\(day)T12:00:00Z", strategy: .iso8601)) }
        #expect(try !on("2027-01-01") && on("2027-01-02") && on("2027-04-02") && !on("2027-04-03"))
    }
}
