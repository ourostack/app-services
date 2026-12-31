@_exported import AccountRules
import Foundation

extension AccountContact {
    /// `surelyPlusOne(_:region:)`, for where this phone says it is.
    public static func surelyPlusOne(_ typed: String) -> String? {
        surelyPlusOne(typed, region: Locale.current.region?.identifier)
    }
}
