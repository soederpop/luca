import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// A file waiting in a chat's message box, to go out with the next message.
/// The host saves it in the project and shows pictures to the model.
struct ChatAttachmentDraft: Identifiable, Equatable {
    let id = UUID()
    let name: String
    let mime: String
    let data: Data

    var isImage: Bool { mime.hasPrefix("image/") }
    var isVideo: Bool { mime.hasPrefix("video/") }
    var sizeText: String { ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file) }
    /// A small picture for the tray; nil for anything that is not a picture.
    var thumbnail: NSImage? { isImage ? NSImage(data: data) : nil }

    static func == (a: Self, b: Self) -> Bool { a.id == b.id }
}

/// Reading attachments from the pasteboard, a drop and the file picker.
/// `mime(forExtension:)`, `keepsAsIs(mime:)` and `pastesFiles` are pure, so
/// `ChatAttachmentsTests` checks them.
enum ChatAttachments {
    /// One file at most this big; the host takes 500 MB per message.
    static let maxBytes = 300 * 1024 * 1024
    /// Picture types every vision model takes. Other pictures become PNG.
    static let modelImageTypes: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]

    static func mime(forExtension ext: String) -> String {
        UTType(filenameExtension: ext.lowercased())?.preferredMIMEType ?? "application/octet-stream"
    }

    /// False for a picture a model cannot take as it is (HEIC, TIFF, BMP):
    /// it goes out as PNG.
    static func keepsAsIs(mime: String) -> Bool {
        !mime.hasPrefix("image/") || modelImageTypes.contains(mime)
    }

    /// A file from disk. Nil, with a flash, when it cannot be read or is too big.
    @MainActor
    static func load(_ url: URL) -> ChatAttachmentDraft? {
        let name = url.lastPathComponent
        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > maxBytes {
            Shell.shared.flash("\(name) is too big to attach (\(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)); 300 MB at most)")
            return nil
        }
        var isFolder: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder), isFolder.boolValue {
            Shell.shared.flash("\(name) is a folder: attach the files in it")
            return nil
        }
        guard let data = try? Data(contentsOf: url) else {
            Shell.shared.flash("Could not read \(name)")
            return nil
        }
        return picture(name: name, mime: mime(forExtension: url.pathExtension), data: data)
    }

    /// A picture a model cannot take is made PNG; anything else stays as it is.
    static func picture(name: String, mime: String, data: Data) -> ChatAttachmentDraft {
        guard !keepsAsIs(mime: mime), let image = NSImage(data: data), let png = pngData(image) else {
            return ChatAttachmentDraft(name: name, mime: mime, data: data)
        }
        let base = (name as NSString).deletingPathExtension
        return ChatAttachmentDraft(name: (base.isEmpty ? "image" : base) + ".png", mime: "image/png", data: png)
    }

    static func pngData(_ image: NSImage) -> Data? {
        guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    /// Whether a paste is files or pictures rather than text. Text that comes
    /// with a picture (a spreadsheet's cells, a styled note) stays text; a
    /// picture whose only text is its web address is a picture.
    static func pastesFiles(hasFiles: Bool, hasImage: Bool, text: String?) -> Bool {
        if hasFiles { return true }
        guard hasImage else { return false }
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return true }
        return !text.contains(where: \.isWhitespace) && (text.hasPrefix("http://") || text.hasPrefix("https://") || text.hasPrefix("file://"))
    }

    /// Every file or picture on the pasteboard, or nil when the paste is text.
    /// Several copied files, or several pictures, all come in.
    @MainActor
    static func read(_ pasteboard: NSPasteboard) -> [ChatAttachmentDraft]? {
        let urls = (pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
        let imageTypes: [NSPasteboard.PasteboardType] = [.png, .tiff, NSPasteboard.PasteboardType("public.jpeg"), NSPasteboard.PasteboardType("public.heic")]
        let items = pasteboard.pasteboardItems ?? []
        let hasImage = items.contains { item in imageTypes.contains { item.types.contains($0) } }
        guard pastesFiles(hasFiles: !urls.isEmpty, hasImage: hasImage, text: pasteboard.string(forType: .string)) else { return nil }
        if !urls.isEmpty { return urls.compactMap(load) }
        var out: [ChatAttachmentDraft] = []
        for (index, item) in items.enumerated() {
            let name = items.count > 1 ? "pasted-\(index + 1)" : "pasted"
            if let png = item.data(forType: .png) {
                out.append(ChatAttachmentDraft(name: "\(name).png", mime: "image/png", data: png))
            } else if let jpeg = item.data(forType: NSPasteboard.PasteboardType("public.jpeg")) {
                out.append(ChatAttachmentDraft(name: "\(name).jpg", mime: "image/jpeg", data: jpeg))
            } else if let other = item.data(forType: .tiff) ?? item.data(forType: NSPasteboard.PasteboardType("public.heic")) {
                out.append(picture(name: "\(name).tiff", mime: "image/tiff", data: other))
            }
        }
        return out
    }

    /// Files and pictures dropped on a chat. Calls back on the main thread.
    static func read(_ providers: [NSItemProvider], done: @escaping @MainActor ([ChatAttachmentDraft]) -> Void) {
        let group = DispatchGroup()
        let lock = NSLock()
        var found: [(Int, ChatAttachmentDraft)] = []
        func add(_ index: Int, _ draft: ChatAttachmentDraft?) {
            guard let draft else { return }
            lock.lock(); found.append((index, draft)); lock.unlock()
        }
        for (index, provider) in providers.enumerated() {
            group.enter()
            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    DispatchQueue.main.async {
                        if let url { MainActor.assumeIsolated { add(index, load(url)) } }
                        group.leave()
                    }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    if let data {
                        let type = provider.registeredTypeIdentifiers.compactMap { UTType($0) }.first { $0.conforms(to: .image) }
                        let ext = type?.preferredFilenameExtension ?? "png"
                        add(index, picture(name: "dropped-\(index + 1).\(ext)", mime: type?.preferredMIMEType ?? "image/png", data: data))
                    }
                    group.leave()
                }
            } else {
                group.leave()
            }
        }
        group.notify(queue: .main) {
            let drafts = found.sorted { $0.0 < $1.0 }.map(\.1)
            MainActor.assumeIsolated { done(drafts) }
        }
    }

    /// The file picker, several files at once.
    @MainActor
    static func pick(done: @escaping ([ChatAttachmentDraft]) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.prompt = "Attach"
        panel.message = "Files to attach to the next message"
        panel.begin { response in
            guard response == .OK else { return }
            done(panel.urls.compactMap(load))
        }
    }
}

// MARK: - Views

/// The files waiting in the message box: a picture's thumbnail, else a
/// glyph, the name and size, and an x to take it out.
struct ChatAttachmentTray: View {
    let files: [ChatAttachmentDraft]
    let remove: (UUID) -> Void
    private var p: KitPalette { Theme.palette }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: KitTokens.Space.s3) {
                ForEach(files) { file in
                    HStack(spacing: KitTokens.Space.s3) {
                        ChatAttachmentIcon(image: file.thumbnail, mime: file.mime, size: 40)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(file.name).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
                                .foregroundStyle(p.text.color).lineLimit(1).truncationMode(.middle)
                            Text(file.sizeText).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs)).foregroundStyle(p.textFaint.color)
                        }
                        .frame(maxWidth: 160, alignment: .leading)
                        Button { remove(file.id) } label: {
                            Image(systemName: "xmark").font(WorkbenchStyle.caption()).foregroundStyle(p.textFaint.color)
                        }
                        .buttonStyle(.plain)
                        .help("Take it out")
                    }
                    .padding(KitTokens.Space.s3)
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.raised.color))
                    .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(p.border.color, lineWidth: 1))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A sent message's files. A click opens one in its own app; a picture of
/// a project on this Mac shows as a thumbnail.
struct ChatAttachmentChips: View {
    let attachments: [WorkbenchChatAttachment]
    let url: (WorkbenchChatAttachment) -> URL?
    let open: (WorkbenchChatAttachment) -> Void
    private var p: KitPalette { Theme.palette }

    var body: some View {
        WrapLayout(spacing: KitTokens.Space.s3) {
            ForEach(attachments, id: \.self) { a in
                Button { open(a) } label: {
                    HStack(spacing: KitTokens.Space.s3) {
                        ChatAttachmentIcon(image: a.isImage ? Self.thumbnail(url(a)) : nil, mime: a.mime, size: a.isImage ? 64 : 22)
                        Text(a.name).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs)).foregroundStyle(p.textBody.color)
                            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 180, alignment: .leading)
                        if let size = a.sizeText {
                            Text(size).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs)).foregroundStyle(p.textFaint.color)
                        }
                    }
                    .padding(KitTokens.Space.s2)
                    .background(RoundedRectangle(cornerRadius: KitTokens.Radius.md).fill(p.surface.color.opacity(0.6)))
                    .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.md).stroke(p.border.color, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .help(a.path.isEmpty ? a.name : a.path)
            }
        }
    }

    private static let cache = NSCache<NSURL, NSImage>()

    /// A small copy of a saved picture, read once per file.
    static func thumbnail(_ url: URL?) -> NSImage? {
        guard let url else { return nil }
        if let hit = cache.object(forKey: url as NSURL) { return hit }
        guard let image = NSImage(contentsOf: url) else { return nil }
        let side: CGFloat = 128
        let scale = min(side / max(image.size.width, 1), side / max(image.size.height, 1), 1)
        let small = NSImage(size: NSSize(width: image.size.width * scale, height: image.size.height * scale), flipped: false) { rect in
            image.draw(in: rect)
            return true
        }
        cache.setObject(small, forKey: url as NSURL)
        return small
    }
}

/// A picture, else a glyph for the kind of file.
struct ChatAttachmentIcon: View {
    let image: NSImage?
    let mime: String
    let size: CGFloat
    private var p: KitPalette { Theme.palette }

    var body: some View {
        if let image {
            Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: KitTokens.Radius.sm))
        } else {
            Image(systemName: Self.glyph(mime))
                .font(.system(size: min(size * 0.5, 16)))
                .foregroundStyle(p.textMuted.color)
                .frame(width: size, height: size)
        }
    }

    static func glyph(_ mime: String) -> String {
        if mime.hasPrefix("image/") { return "photo" }
        if mime.hasPrefix("video/") { return "film" }
        if mime.hasPrefix("audio/") { return "waveform" }
        if mime == "application/pdf" { return "doc.richtext" }
        if mime.hasPrefix("text/") || mime.hasSuffix("json") { return "doc.text" }
        return "doc"
    }
}
