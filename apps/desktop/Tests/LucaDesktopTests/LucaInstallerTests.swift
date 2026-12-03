import XCTest
@testable import LucaDesktop

final class LucaInstallerTests: XCTestCase {
    func testInstallDirIsInstallShsFolder() {
        XCTAssertEqual(LucaInstaller.installDir(home: "/h", environment: [:]), "/h/.luca/bin")
        XCTAssertEqual(LucaInstaller.installDir(home: "/h", environment: ["LUCA_INSTALL_DIR": "/x"]), "/x")
        XCTAssertEqual(LucaInstaller.installDir(home: "/h", environment: ["LUCA_INSTALL_DIR": ""]), "/h/.luca/bin")
    }

    func testDownloadsTheLatestAppleSiliconBinary() {
        XCTAssertEqual(LucaInstaller.downloadURL.absoluteString,
                       "https://github.com/soederpop/luca/releases/latest/download/luca-darwin-arm64")
    }

    func testTheSearchPathFindsTheInstalledBinary() {
        let path = HostCommand.searchPath(loginPath: nil, environmentPath: "/usr/bin", home: "/h")
        XCTAssertTrue(path.contains("/h/.luca/bin"))
        let found = HostCommand.executable("luca", searchPath: path, home: "/h", isExecutable: { $0 == "/h/.luca/bin/luca" })
        XCTAssertEqual(found, "/h/.luca/bin/luca")
    }

    func testShellLinesMatchInstallSh() {
        XCTAssertEqual(ShellPathLine.edit(shell: "/bin/zsh", home: "/h", dir: "/h/.luca/bin"),
                       .init(file: "/h/.zshenv", line: "export PATH=\"/h/.luca/bin:$PATH\""))
        XCTAssertEqual(ShellPathLine.edit(shell: "/bin/bash", home: "/h", dir: "/d")?.file, "/h/.bash_profile")
        XCTAssertEqual(ShellPathLine.edit(shell: "/opt/homebrew/bin/fish", home: "/h", dir: "/d"),
                       .init(file: "/h/.config/fish/config.fish", line: "fish_add_path /d"))
        XCTAssertNil(ShellPathLine.edit(shell: "/bin/tcsh", home: "/h", dir: "/d"))
    }

    func testTheLineIsAddedOnce() {
        let line = "export PATH=\"/d:$PATH\""
        XCTAssertEqual(ShellPathLine.appended(to: nil, line: line), "\n# Added by the Luca installer\n\(line)\n")
        XCTAssertEqual(ShellPathLine.appended(to: "alias x=y", line: line), "alias x=y\n\n# Added by the Luca installer\n\(line)\n")
        XCTAssertNil(ShellPathLine.appended(to: "a\n\(line)\n", line: line))
    }

    func testApplyWritesTheFileAndIsIdempotent() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let edit = ShellPathLine.Edit(file: dir.appendingPathComponent("sub/.zshrc").path, line: "export PATH=\"/d:$PATH\"")
        XCTAssertTrue(try ShellPathLine.apply(edit))
        XCTAssertFalse(try ShellPathLine.apply(edit))
        let text = try String(contentsOfFile: edit.file, encoding: .utf8)
        XCTAssertEqual(text.components(separatedBy: edit.line).count, 2)
    }
}
