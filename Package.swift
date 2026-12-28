// swift-tools-version: 6.1
import PackageDescription

// The iPhone half: signing in, showing a server it's the real app, and crash reports. server/ is the other half.
let package = Package(
    name: "AppServices",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "AccountKit", targets: ["AccountKit"]),
        .library(name: "AppProofKit", targets: ["AppProofKit"]),
        .library(name: "DiagnosticsKit", targets: ["DiagnosticsKit"]),
    ],
    targets: [
        .target(name: "AccountKit"),
        .target(name: "AppProofKit"),
        .target(name: "DiagnosticsKit"),
        .testTarget(name: "AccountKitTests", dependencies: ["AccountKit"]),
        .testTarget(name: "AppProofKitTests", dependencies: ["AppProofKit"]),
        .testTarget(name: "DiagnosticsKitTests", dependencies: ["DiagnosticsKit"]),
    ],
    swiftLanguageModes: [.v6]
)
