import XCTest
@testable import LucaDesktop

final class FontSettingsTests: XCTestCase {
    func testReadsMonoFromSettings() {
        XCTAssertEqual(FontSettings.monoName(settings: "fonts:\n  mono: Operator Mono\n"), "Operator Mono")
        XCTAssertEqual(FontSettings.monoName(settings: "fonts:\n  mono: '  Menlo '\n"), "Menlo")
    }

    func testMissingOrBadKeyIsNil() {
        XCTAssertNil(FontSettings.monoName(settings: "hostCommand: [luca, workbench]\n"))
        XCTAssertNil(FontSettings.monoName(settings: "fonts:\n  mono: ''\n"))
        XCTAssertNil(FontSettings.monoName(settings: "fonts: Menlo\n"))
        XCTAssertNil(FontSettings.monoName(settings: "fonts: [\n"))
    }

    func testWebStackPutsTheFontFirst() {
        XCTAssertEqual(FontSettings.webMono(nil), FontSettings.webMonoStack)
        XCTAssertEqual(FontSettings.webMono("Operator Mono"), "\"Operator Mono\", " + FontSettings.webMonoStack)
    }

    func testResolvesInstalledFamilyByWeight() {
        let regular = FontSettings.resolve("Menlo", size: 12, weight: .regular)
        let bold = FontSettings.resolve("Menlo", size: 12, weight: .bold)
        XCTAssertEqual(regular?.familyName, "Menlo")
        XCTAssertNotEqual(regular?.fontName, bold?.fontName)
        XCTAssertNil(FontSettings.resolve("No Such Font 123", size: 12, weight: .regular))
    }
}
