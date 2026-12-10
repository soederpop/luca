import AppKit
import AVFoundation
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

    /// Movies record what the Mac plays (this app left out) and the mic.
    /// Kept in the app's defaults. Both can go off and on in the middle of
    /// a movie: the stream keeps running and the writer puts silence in
    /// while one is off, so the tracks stay in time. The mic is only opened
    /// when it is on as a movie starts (no mic prompt or orange dot
    /// otherwise); turned on later, it joins the next movie.
    @Published var systemAudio = TileCapture.prefs.object(forKey: "capture.systemAudio") as? Bool ?? true {
        didSet { Self.prefs.set(systemAudio, forKey: "capture.systemAudio"); writer?.systemAudio = systemAudio }
    }
    @Published var microphone = TileCapture.prefs.object(forKey: "capture.microphone") as? Bool ?? false {
        didSet { Self.prefs.set(microphone, forKey: "capture.microphone"); writer?.microphone = microphone }
    }
    private static let prefs = UserDefaults.standard

    private var stream: SCStream?
    private var writer: MovieWriter?
    private var movie: URL?

    /// The movie that records has a mic track.
    var micTrack: Bool { writer?.hasMic ?? false }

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
        // Every other window left out, rather than only these let in: the
        // picture is the same, but audio follows the apps a filter takes, and
        // an include filter would take only this app (whose sound is left
        // out). A window that opens during a movie is in it.
        let others = content.windows.filter { !numbers.contains($0.windowID) }
        let filter = SCContentFilter(display: display, excludingWindows: others)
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
        // The Mac's sound always streams, so "off" can be undone mid-movie.
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.captureMicrophone = microphone
        config.sampleRate = 48_000
        config.channelCount = 2
        let url = try destination(target, ext: "mov")
        let writer = try MovieWriter(url: url, width: config.width, height: config.height, mic: microphone)
        writer.systemAudio = systemAudio
        writer.microphone = microphone
        let stream = SCStream(filter: filter, configuration: config, delegate: nil)
        try stream.addStreamOutput(writer, type: .screen, sampleHandlerQueue: writer.queue)
        try stream.addStreamOutput(writer, type: .audio, sampleHandlerQueue: writer.queue)
        if microphone { try stream.addStreamOutput(writer, type: .microphone, sampleHandlerQueue: writer.queue) }
        try await stream.startCapture()
        self.stream = stream
        self.writer = writer
        movie = url
        recordingSince = Date()
        return url
    }

    /// Stop the movie. Returns the file once it is written.
    func stopMovie() async throws -> URL {
        guard let stream, let writer, let movie else { throw Failure.message("Not recording") }
        defer {
            self.stream = nil
            self.writer = nil
            self.movie = nil
            recordingSince = nil
        }
        try? await stream.stopCapture()
        try await writer.finish()
        return movie
    }
}

/// Writes a movie from the stream's samples: H.264 video, and one AAC
/// track each for the Mac's sound (stereo) and the mic (mono). A source
/// that is off gets its samples zeroed, not dropped, so the tracks keep
/// their timing.
private final class MovieWriter: NSObject, SCStreamOutput, @unchecked Sendable {
    let queue = DispatchQueue(label: "luca.desktop.capture")
    let hasMic: Bool
    private let lock = NSLock()
    private var _systemAudio = true
    private var _microphone = true
    var systemAudio: Bool {
        get { lock.withLock { _systemAudio } }
        set { lock.withLock { _systemAudio = newValue } }
    }
    var microphone: Bool {
        get { lock.withLock { _microphone } }
        set { lock.withLock { _microphone = newValue } }
    }

    private let writer: AVAssetWriter
    private let video: AVAssetWriterInput
    private let audio: AVAssetWriterInput
    private let mic: AVAssetWriterInput?
    /// Set by the first complete frame; samples before it are dropped.
    private var started = false
    private var failed: String?

    init(url: URL, width: Int, height: Int, mic withMic: Bool) throws {
        writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
        ])
        // AAC: the stream's PCM does not go into a movie as it comes.
        let aac = { (channels: Int) -> [String: Any] in
            [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: channels, AVEncoderBitRateKey: channels * 96_000]
        }
        audio = AVAssetWriterInput(mediaType: .audio, outputSettings: aac(2))
        mic = withMic ? AVAssetWriterInput(mediaType: .audio, outputSettings: aac(1)) : nil
        hasMic = withMic
        super.init()
        for input in [video, audio] + (mic.map { [$0] } ?? []) {
            input.expectsMediaDataInRealTime = true
            guard writer.canAdd(input) else { throw TileCapture.Failure.message("Can't write a movie track") }
            writer.add(input)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard failed == nil, sample.isValid else { return }
        switch type {
        case .screen:
            // Only frames with new pixels; idle and blank ones carry none.
            guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
                  let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
            if !started {
                guard writer.startWriting() else { failed = writer.error?.localizedDescription ?? "can't start"; return }
                writer.startSession(atSourceTime: sample.presentationTimeStamp)
                started = true
            }
            if video.isReadyForMoreMediaData { video.append(sample) }
        case .audio:
            append(sample, to: audio, on: systemAudio)
        case .microphone:
            if let mic { append(sample, to: mic, on: microphone) }
        @unknown default:
            break
        }
    }

    private func append(_ sample: CMSampleBuffer, to input: AVAssetWriterInput, on: Bool) {
        guard started, input.isReadyForMoreMediaData else { return }
        if !on, let block = CMSampleBufferGetDataBuffer(sample) {
            CMBlockBufferFillDataBytes(with: 0, blockBuffer: block, offsetIntoDestination: 0, dataLength: CMBlockBufferGetDataLength(block))
        }
        input.append(sample)
    }

    /// Close the tracks and write the file. Runs on the sample queue, after
    /// any sample still in it.
    func finish() async throws {
        let state: (Bool, String?) = await withCheckedContinuation { done in
            queue.async { done.resume(returning: (self.started, self.failed)) }
        }
        if let failed = state.1 { throw TileCapture.Failure.message("The movie failed: \(failed)") }
        guard state.0 else { throw TileCapture.Failure.message("The movie got no frames") }
        video.markAsFinished()
        audio.markAsFinished()
        mic?.markAsFinished()
        await writer.finishWriting()
        if writer.status != .completed {
            throw TileCapture.Failure.message("The movie failed: \(writer.error?.localizedDescription ?? "unknown")")
        }
    }
}
