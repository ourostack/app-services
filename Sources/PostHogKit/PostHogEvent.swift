import Foundation

/// What one property of an event may hold. Nothing nested, so a whole record can't slip in.
public enum EventValue: Codable, Equatable, Sendable {
    case string(String), int(Int), double(Double), bool(Bool)

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let bool = try? value.decode(Bool.self) { self = .bool(bool) }
        else if let int = try? value.decode(Int.self) { self = .int(int) }
        else if let double = try? value.decode(Double.self) { self = .double(double) }
        else { self = .string(try value.decode(String.self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .string(let it): try value.encode(it)
        case .int(let it): try value.encode(it)
        case .double(let it): try value.encode(it)
        case .bool(let it): try value.encode(it)
        }
    }
}

extension EventValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .int(value) }
    public init(floatLiteral value: Double) { self = .double(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
}

/// An event kept to send later. `at` is missing on one an app kept before it used this library.
struct KeptEvent: Codable {
    let event: String
    let properties: [String: EventValue]
    var at: Date?
}

struct Payload: Encodable {
    let apiKey: String
    let event: String
    let who: String
    let properties: [String: EventValue]
    let timestamp: String

    private enum CodingKeys: String, CodingKey {
        case apiKey = "api_key", event, who = "distinct_id", properties, timestamp
    }
}
