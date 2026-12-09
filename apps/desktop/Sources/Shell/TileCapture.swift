import AppKit
import CoreMedia
import ScreenCaptureKit
import UniformTypeIdentifiers
import Yams

/// Where captures go and what they are called. Pure, so it is tested
/// without windows or permissions.
///
/// `~/.luca/desktop/settings.yml`:
///
///     screenCaptures:
///       dir: ~/Desktop/screen-captures   # the default
///       projectFolder: true              # a project's own screen-captures/ wins
///
/// Read on each capture, so a change needs no restart.
enum CapturePlan {
    struct Settings: Equatable {
        /// Nil: `~/Desktop/screen-captures`.
        var dir: String? = nil
        /// When the tile's project has a `screen-captures` folder, use it.
        var projectFolder = true
    }

    static let folderName = "screen-captures"

    static func settings(yaml: String) -> Settings {
        guard let root = (try? Yams.load(yaml: yaml)) as? [String: Any],
              let section = root["screenCaptures"] as? [String: Any] else { return Settings() }
        var out = Settings()
        if let dir = (section["dir"] as? String)?.trimmingCharacters(in: .whitespaces), !dir.isEmpty { out.dir = dir }
        if let flag = section["projectFolder"] as? Bool { out.projectFolder = flag }
        return out
    }

    /// The project's `screen-captures/` when it has one (and the setting
    /// allows it), else the configured folder, else the Desktop's.
    static func folder(_ settings: Settings, project: String?, home: String, isFolder: (String) -> Bool) -> String {
        if settings.projectFolder, let project {
            let local = (project as NSString).appendingPathComponent(folderName)
            if isFolder(local) { return local }
        }
        guard let dir = settings.dir else { return (home as NSString).appendingPathComponent("Desktop/" + folderName) }
        if dir == "~" { return home }
        if dir.hasPrefix("~/") { return (home as NSString).appendingPathComponent(String(dir.dropFirst(2))) }
        return dir
    }

    /// `luca-console-2026-12-09-014501.png`. Only letters, digits, `.`, `_`, `-`.
    static func fileName(label: String, what: String, date: Date, ext: String) -> String {
        let clean = { (s: String) in
            String(s.map { $0.isLetter || $0.isNumber || "._-".contains($0) ? $0 : "-" })
        }
        let stamp = DateFormatter()
        stamp.locale = Locale(identifier: "en_US_POSIX")
        stamp.dateFormat = "yyyy-MM-dd-HHmmss"
        return "\(clean(label))-\(clean(what))-\(stamp.string(from: date)).\(ext)"
    }

    /// The box around the windows, in CoreGraphics screen points (origin at
    /// the top left of the main display). AppKit frames start at the bottom
    /// left, so y flips on the main display's height.
    static func box(_ frames: [CGRect], mainHeight: CGFloat) -> CGRect {
        let union = frames.dropFirst().reduce(frames.first ?? .zero) { $0.union($1) }
        return CGRect(x: union.minX, y: mainHeight - union.maxY, width: union.width, height: union.height).integral
    }

    /// H.264 wants even pixel sizes.
    static func even(_ value: CGFloat) -> Int {
        let n = Int(value.rounded())
        return max(2, n - n % 2)
    }
}

/// Pictures and movies of tiles (`Space i`, `Space I`, `Space V`,
/// `:capture`). ScreenCaptureKit takes only the tile windows asked for, so
/// a group comes out as its tiles on a clear ground, with no other app,
/// panel or status line in the shot. It needs the Screen Recording
/// permission; macOS asks the first time.
@MainActor
final class TileCapture: NSObject, ObservableObject {
    static let shared = TileCapture()

    /// While a movie records: when it started, for the status line.
    @Published private(set) var recordingSince: Date?
    private var stream: SCStream?
    private var output: SCRecordingOutput?
    private var movie: URL?
    private let frames = FrameSink()

    struct Target {
        /// The tile windows to capture. With `wholeScreen`, only which
        /// display (the one under the first window, else the main one).
        let windows: [NSWindow]
        var wholeScreen = false
        /// The tile's project folder on this Mac, nil for app tiles and ssh projects.
        let project: String?
        let label: String
        let what: String
    }

    enum Failure: Error, LocalizedError {
        case message(String)
        var errorDescription: String? { if case .message(let text) = self { return text }; return nil }
    }

    // MARK: Files

    private func destination(_ target: Target, ext: String) throws -> URL {
        let yaml = (try? String(contentsOf: ProjectHub.settings, encoding: .utf8)) ?? ""
        let folder = CapturePlan.folder(CapturePlan.settings(yaml: yaml), project: target.project,
                                        home: NSHomeDirectory(), isFolder: { path in
            var dir: ObjCBool = false
            return FileManager.default.fileExists(atPath: path, isDirectory: &dir) && dir.boolValue
        })
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        let name = CapturePlan.fileName(label: target.label, what: target.what, date: Date(), ext: ext)
        return URL(fileURLWithPath: folder).appendingPathComponent(name)
    }

    // MARK: ScreenCaptureKit

    private func filter(for target: Target) async throws -> (SCContentFilter, CGRect) {
        let windows = target.windows
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw Failure.message("Screen capture needs the Screen Recording permission: System Settings > Privacy & Security > Screen Recording, then restart the app")
        }
        if target.wholeScreen {
            // Everything on the display, other apps too.
            let mainHeight = NSScreen.screens.first?.frame.height ?? 0
            let center = windows.first.map { CapturePlan.box([$0.frame], mainHeight: mainHeight) }.map { CGPoint(x: $0.midX, y: $0.midY) }
            guard let display = center.flatMap({ c in content.displays.first { $0.frame.contains(c) } }) ?? content.displays.first else {
                throw Failure.message("No display to capture")
            }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            return (filter, CGRect(x: 0, y: 0, width: display.frame.width, height: display.frame.height))
        }
        let numbers = Set(windows.map { CGWindowID($0.windowNumber) })
        let shareable = content.windows.filter { numbers.contains($0.windowID) }
        guard !shareable.isEmpty else { throw Failure.message("Nothing to capture: the tile is not on screen") }
        let mainHeight = NSScreen.screens.first?.frame.height ?? 0
        let box = CapturePlan.box(windows.map(\.frame), mainHeight: mainHeight)
        let center = CGPoint(x: box.midX, y: box.midY)
        guard let display = content.displays.first(where: { $0.frame.contains(center) }) ?? content.displays.first else {
            throw Failure.message("No display to capture")
        }
        let filter = SCContentFilter(display: display, including: shareable)
        let inDisplay = box.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        return (filter, inDisplay)
    }

    private func configuration(_ filter: SCContentFilter, rect: CGRect, clear: Bool) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        let scale = CGFloat(filter.pointPixelScale)
        config.sourceRect = rect
        config.width = CapturePlan.even(rect.width * scale)
        config.height = CapturePlan.even(rect.height * scale)
        config.showsCursor = false
        if clear { config.backgroundColor = CGColor.clear }
        return config
    }

    /// A PNG of the windows. Returns where it went.
    func image(_ target: Target) async throws -> URL {
        let (filter, rect) = try await filter(for: target)
        let config = configuration(filter, rect: rect, clear: true)
        let picture = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        let url = try destination(target, ext: "png")
        guard let sink = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
            throw Failure.message("Can't write \(url.path)")
        }
        CGImageDestinationAddImage(sink, picture, nil)
        guard CGImageDestinationFinalize(sink) else { throw Failure.message("Can't write \(url.path)") }
        return url
    }

    var isRecording: Bool { stream != nil }

    /// Start a movie of the windows. The box is fixed when it starts.
    func startMovie(_ target: Target) async throws -> URL {
        guard stream == nil else { throw Failure.message("Already recording") }
        let (filter, rect) = try await filter(for: target)
        let config = configuration(filter, rect: rect, clear: false)
        config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        config.queueDepth = 6
        let url = try destination(target, ext: "mov")
        let recording = SCRecordingOutputConfiguration()
        recording.outputURL = url
        recording.outputFileType = .mov
        recording.videoCodecType = .h264
        let output = SCRecordingOutput(configuration: recording, delegate: frames)
        let stream = SCStream(filter: filter, configuration: config, delegate: nil)
        // A screen output keeps frames flowing to the recording.
        try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: frames.queue)
        try stream.addRecordingOutput(output)
        try await stream.startCapture()
        self.stream = stream
        self.output = output
        movie = url
        recordingSince = Date()
        return url
    }

    /// Stop the movie. Returns the file once it is written.
    func stopMovie() async throws -> URL {
        guard let stream, let movie else { throw Failure.message("Not recording") }
        let finished = frames.waitForFinish()
        defer {
            self.stream = nil
            output = nil
            self.movie = nil
            recordingSince = nil
        }
        try await stream.stopCapture()
        await finished.value
        return movie
    }
}

/// The stream's screen output (frames are dropped: the recording output
/// writes the file) and the recording output's delegate.
private final class FrameSink: NSObject, SCStreamOutput, SCRecordingOutputDelegate, @unchecked Sendable {
    let queue = DispatchQueue(label: "luca.desktop.capture")
    private let lock = NSLock()
    private var done: CheckedContinuation<Void, Never>?

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {}

    /// Resolves when the recording output says the file is finished, or
    /// after 5 s, so a missing callback never hangs the stop.
    func waitForFinish() -> Task<Void, Never> {
        Task {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                lock.withLock { done = continuation }
                DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [weak self] in self?.finish() }
            }
        }
    }

    private func finish() {
        let continuation = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            defer { done = nil }
            return done
        }
        continuation?.resume()
    }

    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) { finish() }

    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
        AppLogger.info("Luca Desktop: recording failed: \(error.localizedDescription)")
        finish()
    }
}
