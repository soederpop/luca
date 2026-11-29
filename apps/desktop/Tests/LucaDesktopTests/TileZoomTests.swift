import XCTest
import Combine
@testable import LucaDesktop

@MainActor
final class TileZoomTests: XCTestCase {
    private var suite = ""
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suite = "luca-desktop-zoom-tests-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    // MARK: Levels

    func testLevelsStayBetweenHalfAndTripleInTenPercentSteps() {
        XCTAssertEqual(TileZoom.clamp(1.04), 1.0)
        XCTAssertEqual(TileZoom.clamp(1.26), 1.3)
        XCTAssertEqual(TileZoom.clamp(0.1), 0.5)
        XCTAssertEqual(TileZoom.clamp(9), 3.0)
        XCTAssertEqual(TileZoom.clamp(.nan), 1.0)
    }

    /// Ten steps up and ten down end where they began: no drift from 0.1.
    func testStepsDoNotDrift() {
        var level = 1.0
        for _ in 0..<10 { level = TileZoom.stepped(level, by: 1) }
        XCTAssertEqual(level, 2.0)
        for _ in 0..<10 { level = TileZoom.stepped(level, by: -1) }
        XCTAssertEqual(level, 1.0)
        XCTAssertEqual(TileZoom.stepped(1.0, by: 3), 1.3)
        XCTAssertEqual(TileZoom.stepped(2.9, by: 5), 3.0)
        XCTAssertEqual(TileZoom.percent(1.3), 130)
    }

    func testTheCommandLineTakesWordsPercentsAndFactors() {
        XCTAssertEqual(TileZoom.parse("in", from: 1.2), 1.3)
        XCTAssertEqual(TileZoom.parse("out", from: 1.2), 1.1)
        XCTAssertEqual(TileZoom.parse("reset", from: 2.4), 1.0)
        XCTAssertEqual(TileZoom.parse("125", from: 1), 1.3)
        XCTAssertEqual(TileZoom.parse("150%", from: 1), 1.5)
        XCTAssertEqual(TileZoom.parse(" 1.5 ", from: 1), 1.5)
        XCTAssertEqual(TileZoom.parse("900", from: 1), 3.0)
        XCTAssertNil(TileZoom.parse("big", from: 1))
        XCTAssertNil(TileZoom.parse("-20", from: 1))
        XCTAssertNil(TileZoom.parse("", from: 1))
    }

    // MARK: Settings

    func testALevelIsKeptPerScopeAndReadByANewStore() {
        let settings = ZoomSettings(defaults: defaults)
        XCTAssertEqual(settings.level(.documents), 1)
        XCTAssertEqual(settings.set(1.4, for: .documents), 1.4)
        settings.set(0.8, for: .page("luca/app"))
        XCTAssertEqual(settings.level(.documents), 1.4)
        XCTAssertEqual(settings.level(.editors), 1, "the editors keep their own level")
        XCTAssertEqual(settings.level(.page("luca/other")), 1, "a page's level is its own")

        let again = ZoomSettings(defaults: defaults)
        XCTAssertEqual(again.level(.documents), 1.4)
        XCTAssertEqual(again.level(.page("luca/app")), 0.8)
    }

    func testBackTo100PercentIsNotKept() {
        let settings = ZoomSettings(defaults: defaults)
        settings.set(1.5, for: .canvases)
        settings.set(1.0, for: .canvases)
        XCTAssertEqual(settings.levels, [:])
        XCTAssertEqual(defaults.dictionary(forKey: ZoomSettings.key)?.count, 0)
    }

    /// Page zoom had its own table before: its levels come along, once.
    func testTheOldPageTableMovesOver() {
        defaults.set(["luca/app": 1.3, "luca/health": 1.0], forKey: ZoomSettings.oldPageKey)
        let settings = ZoomSettings(defaults: defaults)
        XCTAssertEqual(settings.level(.page("luca/app")), 1.3)
        XCTAssertEqual(settings.level(.page("luca/health")), 1)
        XCTAssertNil(defaults.dictionary(forKey: ZoomSettings.oldPageKey))
        // A reset must hold after the next launch: the old table is gone.
        settings.set(1.0, for: .page("luca/app"))
        XCTAssertEqual(ZoomSettings(defaults: defaults).level(.page("luca/app")), 1)
    }

    func testATileHearsItsOwnScopeOnly() {
        let settings = ZoomSettings(defaults: defaults)
        var heard: [CGFloat] = []
        let watch = settings.changes(.editors).sink { heard.append($0) }
        settings.set(1.2, for: .documents)
        settings.set(1.2, for: .editors)
        settings.set(1.2, for: .editors)
        settings.set(1.0, for: .editors)
        watch.cancel()
        XCTAssertEqual(heard, [1, 1.2, 1], "the level now, then each change of this scope")
    }

    // MARK: Tiles and keys

    func testAPageZoomsByProjectAndPathWithoutTheQuery() {
        let plain = PageContent.address(project: "luca", typed: "/app")
        let query = PageContent.address(project: "luca", typed: "/app?x=1")
        XCTAssertEqual(PageContent.zoomScope(plain), .page("luca/app"))
        XCTAssertEqual(PageContent.zoomScope(query), PageContent.zoomScope(plain))
        XCTAssertNotEqual(PageContent.zoomScope(PageContent.address(project: "other", typed: "/app")), PageContent.zoomScope(plain))
    }

    /// Zoom works while typing in an editor, so its keys are in every mode.
    func testZoomKeysWorkInEveryMode() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        for (action, key) in [("tile.zoom.in", "⌘="), ("tile.zoom.out", "⌘-"), ("tile.zoom.reset", "⌘0")] {
            let binding = map.binding(for: action)
            XCTAssertEqual(binding?.scope, .global, action)
            XCTAssertEqual(map.keyLabel(for: action), key, action)
        }
        var router = KeyRouter(keymap: map)
        router.mode = .insert
        XCTAssertEqual(router.route(KeyStroke(key: "=", cmd: true), kind: "luca-file"), .action("tile.zoom.in", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "-", cmd: true), kind: "luca-file"), .action("tile.zoom.out", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "0", cmd: true), kind: "luca-file"), .action("tile.zoom.reset", count: nil))
        router.mode = .normal
        XCTAssertEqual(router.route(KeyStroke(key: "+"), kind: "luca-canvas"), .action("lucaCanvas.zoom.in", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "0"), kind: "luca-canvas"), .action("lucaCanvas.zoom.reset", count: nil))
    }

    /// The real CodeMirror page in a window: at 200% it lays out in half the
    /// width, so its text draws twice as big, and it still holds the file.
    func testTheSourceEditorPageFollowsTheEditorsZoom() async throws {
        guard SourceEditorController.pageURL != nil else { throw XCTSkip("no source-editor.html") }
        let buffer = WorkbenchDocBuffer()
        buffer.setRaw("const answer = 42\n")
        SourceEditorController.nvimDefault = false
        let editor = SourceEditorController(buffer: buffer, language: "typescript")
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = editor.host
        defer { ZoomSettings.shared.set(TileZoom.standard, for: .editors) }

        var loaded: String?
        for _ in 0..<100 where loaded != "const answer = 42\n" {
            try await Task.sleep(for: .milliseconds(50))
            loaded = await editor.pageContents()
        }
        XCTAssertEqual(loaded, "const answer = 42\n")
        let width: () async -> Double? = { try? await editor.webView.evaluateJavaScript("window.innerWidth") as? Double }

        ZoomSettings.shared.set(1.0, for: .editors)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(editor.webView.pageZoom, 1)
        let plain = await width()
        XCTAssertEqual(plain ?? 0, 800, accuracy: 1)

        ZoomSettings.shared.set(2.0, for: .editors)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(editor.webView.pageZoom, 2)
        let doubled = await width()
        XCTAssertEqual(doubled ?? 0, 400, accuracy: 1)
        let text = await editor.pageContents()
        XCTAssertEqual(text, "const answer = 42\n")
    }

    func testTheCommandLineKnowsZoom() {
        XCTAssertTrue(CommandCatalog.global.contains { $0.answers("zoom") })
    }
}
