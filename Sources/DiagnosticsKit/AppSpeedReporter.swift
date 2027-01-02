#if os(iOS)
import Foundation
import MetricKit

/// Hands the app its opening times and freezes as Apple measures them, about once a day and never from a simulator. The
/// app decides where they go.
///
/// ```swift
/// let speed = AppSpeedReporter { day in
///     posthog.send("example_speed", day.numbers.mapValues { .int($0) }.merging(["app_version": .string(day.version)]) { $1 })
/// }
/// speed.start()
/// ```
///
/// An app about something private gives the numbers to its own server, never to a service on the phone. Macs don't
/// measure this.
public final class AppSpeedReporter: NSObject, MXMetricManagerSubscriber, Sendable {
    private let report: @Sendable (AppSpeed) -> Void

    public init(report: @escaping @Sendable (AppSpeed) -> Void) { self.report = report }

    /// Call it once at launch, and keep the reporter for as long as the app runs.
    public func start() { MXMetricManager.shared.add(self) }

    public func didReceive(_ payloads: [MXMetricPayload]) {
        for payload in payloads {
            // A day that spans an update mixes two versions, and would be put down to the newer one.
            guard !payload.includesMultipleApplicationVersions else { continue }
            if let speed = AppSpeed(
                version: payload.latestApplicationVersion, began: payload.timeStampBegin,
                opens: Self.bars(payload.applicationLaunchMetrics?.histogrammedTimeToFirstDraw),
                freezes: Self.bars(payload.applicationResponsivenessMetrics?.histogrammedApplicationHangTime)
            ) { report(speed) }
        }
    }

    private static func bars(_ chart: MXHistogram<UnitDuration>?) -> [AppSpeed.Bar] {
        (chart?.bucketEnumerator.allObjects as? [MXHistogramBucket<UnitDuration>] ?? []).map {
            AppSpeed.Bar(from: $0.bucketStart.converted(to: .milliseconds).value, to: $0.bucketEnd.converted(to: .milliseconds).value, count: $0.bucketCount)
        }
    }
}
#endif
