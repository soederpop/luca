import SwiftUI
import AppKit
import AVFoundation

/// `luca://<project>/voice`: voice setup. Which speech-to-text and
/// text-to-speech engines this machine has, which ones a chat uses, and how
/// to get the others (ElevenLabs, Telnyx, VoiceBox, an OpenAI-compatible
/// server such as Kokoro or Whisper, whisper.cpp). The host reads and writes
/// all of it (`GET /voice/setup`, the `voiceProviders` feature); the choice
/// is one for every project.
///
/// `s` and `t` choose the engines, `v` the voice, `p` plays a sample, `k`
/// saves a key, `a` adds a server, `x` removes one, `g` gets an engine.
@MainActor
final class VoiceSetupContent: WorkbenchContent {
    static let kind = TileKind(id: "luca-voice", label: "Voice", glyph: "waveform") { uri, _ in
        VoiceSetupContent(uri: uri)
    }

    @Published private(set) var view: WorkbenchVoiceSetup?
    @Published private(set) var error: String?
    @Published private(set) var playing = false
    /// What `voice:` in the app's settings.yml sets: it wins over the choice here.
    @Published private(set) var overrides: VoiceSettings = VoiceSettings()
    /// The voices the chosen text-to-speech engine lists (its own API).
    @Published private(set) var voices: [WorkbenchVoiceList.Voice] = []
    @Published private(set) var voicesFor: String?
    @Published private(set) var voicesError: String?
    @Published private(set) var voicesLoading = false
    /// Text that narrows the voices shown (`/`).
    @Published private(set) var voiceFilter = ""
    /// The voice a sample is playing for, or "" for the chosen one.
    @Published private(set) var playingVoice: String?
    private var task: Task<Void, Never>?
    private var voicesTask: Task<Void, Never>?
    private var player: AVAudioPlayer?

    /// How many voice cards the tile draws; the palette (`v`) has all.
    static let shownVoiceLimit = 60

    init(uri: TileURI) {
        super.init(kindId: Self.kind.id, uri: uri, title: "Voice")
    }

    override func makeBody() -> AnyView { AnyView(VoiceSetupView(model: self)) }

    override func hostChanged(_ client: WorkbenchClient?) {
        if client != nil { reload() } else { task?.cancel(); view = nil }
    }

    override func perform(_ action: String) -> Bool {
        switch action {
        case "lucaVoice.stt": chooseEngine("stt")
        case "lucaVoice.tts": chooseEngine("tts")
        case "lucaVoice.voice": pickVoice()
        case "lucaVoice.filter": askFilter()
        case "lucaVoice.play": play()
        case "lucaVoice.key": pickKey()
        case "lucaVoice.add": addServer()
        case "lucaVoice.remove": pickRemove()
        case "lucaVoice.get": pickGuide()
        case "lucaVoice.reload": reload()
        case "lucaVoice.restart": restartHost()
        default: return false
        }
        return true
    }

    /// The tile's one line: what a chat hears and speaks with.
    nonisolated static func label(_ view: WorkbenchVoiceSetup) -> String {
        "\(view.active.stt ?? "no stt") · \(view.active.tts ?? "no tts")"
    }

    private func take(_ view: WorkbenchVoiceSetup) {
        self.view = view
        error = nil
        overrides = VoiceSettings.load()
        stateLabel = Self.label(view)
        if view.active.tts != voicesFor { loadVoices(view.active.tts) }
    }

    /// Ask the engine for its voices. One list at a time; a newer ask wins.
    func loadVoices(_ tts: String?, then: (() -> Void)? = nil) {
        voicesTask?.cancel()
        voicesFor = tts
        voices = []
        voicesError = nil
        voiceFilter = ""
        guard let tts, let host else { return }
        voicesLoading = true
        voicesTask = Task { [weak self] in
            let list: WorkbenchVoiceList
            do { list = try await host.voiceVoices(tts: tts) } catch { list = WorkbenchVoiceList(voices: [], error: ErrorText.message(error)) }
            guard let self, !Task.isCancelled, self.voicesFor == tts else { return }
            self.voices = list.voices
            self.voicesError = list.error ?? (list.voices.isEmpty ? "\(tts) does not list its voices" : nil)
            self.voicesLoading = false
            then?()
        }
    }

    /// The voices the tile shows: those that match the filter, at most `shownVoiceLimit`.
    nonisolated static func matching(_ voices: [WorkbenchVoiceList.Voice], _ filter: String) -> [WorkbenchVoiceList.Voice] {
        let words = filter.lowercased().split(separator: " ").map(String.init)
        guard !words.isEmpty else { return voices }
        return voices.filter { voice in
            let text = "\(voice.label) \(voice.id)".lowercased()
            return words.allSatisfy { text.contains($0) }
        }
    }

    func askFilter() {
        guard !voices.isEmpty else { return Shell.shared.flash(voicesError ?? "No voices to filter") }
        PaletteController.shared.ask("show voices that match (empty: all)", initial: voiceFilter) { [weak self] text in
            self?.voiceFilter = text.trimmingCharacters(in: .whitespaces)
        }
    }

    private func ask(_ work: @escaping (WorkbenchClient) async throws -> WorkbenchVoiceSetup) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        task = Task { [weak self] in
            do {
                let view = try await work(host)
                guard let self, !Task.isCancelled else { return }
                self.take(view)
            } catch {
                guard let self, !Task.isCancelled else { return }
                self.error = ErrorText.message(error)
                self.stateLabel = "error"
            }
        }
    }

    /// A write: the answer carries the new view; a refusal is one line.
    private func change(_ done: String?, then: (() -> Void)? = nil, _ work: @escaping (WorkbenchClient) async throws -> WorkbenchVoiceChange) {
        guard let host else { return Shell.shared.flash("The workbench host is not running") }
        Task { [weak self] in
            do {
                let answer = try await work(host)
                self?.take(answer.view)
                if let done { Shell.shared.flash(done) }
                then?()
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    func reload() {
        if view == nil { stateLabel = "loading" }
        ask { try await $0.voiceSetup() }
    }

    // MARK: Choose

    func chooseEngine(_ kind: String) {
        guard let view else { return }
        let noun = kind == "stt" ? "speech-to-text" : "text-to-speech"
        let auto = PaletteChoice(title: "Default", detail: "the first \(noun) server in model-providers.yml") { [weak self] in
            self?.choose([kind: ""], done: "\(noun): back to the default")
        }
        PaletteController.shared.choose("\(noun) for every chat", [auto] + view.engines(kind).map { engine in
            PaletteChoice(title: "\(engine.label) · \(engine.id)", detail: "\(engine.status): \(engine.statusText)") { [weak self] in
                self?.use(engine)
            }
        })
    }

    func use(_ engine: WorkbenchVoiceSetup.Engine) {
        let note = engine.status == "ready" ? "" : " (\(engine.statusText))"
        let done = "Chats use \(engine.id) for \(engine.kind == "stt" ? "speech-to-text" : "text-to-speech")\(note)"
        // A new voice engine goes straight on to its voices, read from its API.
        // Only when it lists some: an engine that cannot is no reason to ask for a typed id.
        let next: (() -> Void)? = engine.kind == "tts" ? { [weak self] in
            self?.loadVoices(engine.id) { [weak self] in
                if self?.voices.isEmpty == false { self?.pickVoice() }
            }
        } : nil
        change(done, then: next) { try await $0.voiceChoose([engine.kind: engine.id]) }
    }

    private func choose(_ changes: [String: String], done: String) {
        change(done) { try await $0.voiceChoose(changes) }
    }

    func chooseVoice(_ voice: WorkbenchVoiceList.Voice) {
        guard let tts = view?.active.tts else { return }
        choose(["voice": voice.id], done: "\(tts) speaks as \(voice.label)")
    }

    /// Pick from the voices the engine lists. Typing an id is the last row,
    /// and the only way only when the engine lists none.
    func pickVoice() {
        guard let tts = view?.active.tts else { return Shell.shared.flash("Choose a text-to-speech engine first (t)") }
        guard voicesFor == tts, !voicesLoading else {
            return loadVoices(tts) { [weak self] in self?.pickVoice() }
        }
        guard !voices.isEmpty else {
            Shell.shared.flash(voicesError ?? "\(tts) lists no voices")
            return askVoice(tts)
        }
        let rows = voices.map { voice in
            PaletteChoice(title: voice.label, detail: voice.id == view?.active.voice ? "\(voice.id) · in use" : voice.id) { [weak self] in self?.chooseVoice(voice) }
        }
        let reset = PaletteChoice(title: "Default", detail: "\(tts)'s own voice") { [weak self] in
            self?.choose(["voice": ""], done: "\(tts) speaks with its own voice")
        }
        let typed = PaletteChoice(title: "Another voice id…", detail: "one \(tts) knows that is not listed") { [weak self] in self?.askVoice(tts) }
        PaletteController.shared.choose("voice for \(tts) · \(voices.count) from its API", rows + [reset, typed])
    }

    private func askVoice(_ tts: String) {
        PaletteController.shared.ask("voice id for \(tts)", initial: view?.active.voice ?? "") { [weak self] value in
            let voice = value.trimmingCharacters(in: .whitespaces)
            self?.choose(["voice": voice], done: voice.isEmpty ? "\(tts) speaks with its own voice" : "\(tts) speaks as \(voice)")
        }
    }

    // MARK: Hear it

    /// The host speaks one line with the chosen engine and voice; the app plays it.
    /// `voice` hears one voice of the list before choosing it.
    func play(voice: String? = nil) {
        guard let host, !playing else { return }
        guard view?.active.tts != nil else { return Shell.shared.flash("Choose a text-to-speech engine first (t)") }
        playing = true
        playingVoice = voice ?? ""
        Task { [weak self] in
            defer { self?.playing = false; self?.playingVoice = nil }
            do {
                let sample = try await host.voiceSample(tts: nil, voice: voice)
                guard let data = Data(base64Encoded: sample.wav) else { return Shell.shared.flash("The sample was not audio") }
                let player = try AVAudioPlayer(data: data)
                self?.player = player
                player.play()
                Shell.shared.flash("\(sample.engine)\(sample.voice.isEmpty ? "" : " · \(sample.voice)") answered in \(sample.ms) ms")
            } catch {
                Shell.shared.flash(ErrorText.message(error))
            }
        }
    }

    // MARK: Keys and servers

    func pickKey() {
        var seen = Set<String>()
        let engines = (view?.engines ?? []).filter { $0.keyEnv != nil && seen.insert($0.id).inserted }
        guard !engines.isEmpty else { return Shell.shared.flash("No engine here takes a key") }
        PaletteController.shared.choose("save a key for", engines.map { engine in
            PaletteChoice(title: engine.label, detail: engine.status == "needs key" ? "needs \(engine.keyEnv ?? "a key")" : "has a key: replace it") { [weak self] in
                self?.askKey(engine.id, label: engine.label)
            }
        })
    }

    /// The key is typed into a hidden field and goes to the host once.
    func askKey(_ id: String, label: String) {
        // The host writes the value to the project's .env; the providers file gets only the variable's name.
        PaletteController.shared.ask("\(label) API key · saved to this project's .env", secret: true) { [weak self] value in
            self?.change("\(label) key saved to this project's .env") { try await $0.voiceSetKey(engine: id, value: value) }
        }
    }

    /// An OpenAI-compatible server: kind, URL, a short name, a model.
    func addServer(kind: String? = nil) {
        guard let kind else {
            return PaletteController.shared.choose("add a server that", [
                PaletteChoice(title: "Speaks (text-to-speech)", detail: "Kokoro, or any server with /v1/audio/speech") { [weak self] in self?.addServer(kind: "tts") },
                PaletteChoice(title: "Listens (speech-to-text)", detail: "Whisper, Speaches, or any server with /v1/audio/transcriptions") { [weak self] in self?.addServer(kind: "stt") },
            ])
        }
        PaletteController.shared.ask("base URL, such as http://chief:8880") { [weak self] url in
            PaletteController.shared.ask("a short name for it", initial: kind == "tts" ? "kokoro" : "whisper") { name in
                PaletteController.shared.ask("model (empty: the server's default)", initial: kind == "tts" ? "kokoro" : "") { model in
                    var fields = ["id": name.trimmingCharacters(in: .whitespaces), "kind": kind, "baseURL": url.trimmingCharacters(in: .whitespaces)]
                    if !model.isEmpty { fields["model"] = model.trimmingCharacters(in: .whitespaces) }
                    self?.change("Added \(fields["id"] ?? "") · s or t to use it") { try await $0.voiceAddServer(fields) }
                }
            }
        }
    }

    func pickRemove() {
        var seen = Set<String>()
        let mine = (view?.engines ?? []).filter { $0.configured && seen.insert($0.id).inserted }
        guard !mine.isEmpty else { return Shell.shared.flash("Nothing to remove: no speech server in model-providers.yml") }
        PaletteController.shared.choose("remove from model-providers.yml", mine.map { engine in
            PaletteChoice(title: engine.id, detail: engine.where) { [weak self] in self?.remove(engine) }
        })
    }

    func remove(_ engine: WorkbenchVoiceSetup.Engine) {
        PaletteController.shared.confirm("Remove \(engine.id) from \(view?.configFile ?? "model-providers.yml")?", yes: "Remove") { [weak self] in
            self?.change("Removed \(engine.id)") { try await $0.voiceRemove(id: engine.id) }
        }
    }

    // MARK: Get an engine

    func pickGuide() {
        guard let guides = view?.guides, !guides.isEmpty else { return }
        PaletteController.shared.choose("get a speech engine", guides.map { guide in
            PaletteChoice(title: guide.label, detail: guide.ready ? "set up · \(guide.summary)" : guide.summary) { [weak self] in self?.get(guide) }
        })
    }

    /// What getting it takes: open its page, then ask the key, the server,
    /// or run its installer in a terminal.
    func get(_ guide: WorkbenchVoiceSetup.Guide) {
        if let name = guide.terminal {
            _ = Shell.shared.open(TerminalContent.startAddress(project: projectId, command: name), near: tileId)
            return
        }
        open(guide.link.url)
        switch guide.needs {
        case "key" where guide.keyEnv != nil: askKey(guide.id, label: guide.label)
        case "server": addServer(kind: guide.kinds.first)
        default: break
        }
    }

    func open(_ link: String) {
        guard let url = URL(string: link), url.scheme == "https" else { return }
        NSWorkspace.shared.open(url)
    }

    override func stop() {
        task?.cancel()
        voicesTask?.cancel()
        player?.stop()
        super.stop()
    }
}

struct VoiceSetupView: View {
    @ObservedObject var model: VoiceSetupContent

    private var p: KitPalette { Theme.palette }
    private var tint: Color { WorkbenchStyle.thingColor("assistants") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.section) {
                WorkbenchHostLine(status: model.hostStatus)
                if let error = model.error {
                    WorkbenchCard(tint: p.bad.color) {
                        Text(error).font(WorkbenchStyle.body).foregroundStyle(p.bad.color).textSelection(.enabled)
                    }
                }
                if let view = model.view {
                    header(view)
                    overrideWarning(view)
                    if let tts = view.active.tts { voicesSection(view, tts: tts) }
                    engines(view, kind: "tts", title: "Speaks with", note: "text-to-speech: how a chat's reply sounds", key: "lucaVoice.tts")
                    engines(view, kind: "stt", title: "Hears you with", note: "speech-to-text: what you say becomes the message", key: "lucaVoice.stt")
                    guides(view)
                    files(view)
                } else if model.hostStatus == .running, model.error == nil {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(.horizontal, WorkbenchStyle.Gap.page)
            .padding(.vertical, WorkbenchStyle.Gap.page - KitTokens.Space.s2)
            .frame(maxWidth: WorkbenchStyle.Size.readable + 100, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(p.surface.color)
    }

    private func header(_ view: WorkbenchVoiceSetup) -> some View {
        HStack(alignment: .center, spacing: KitTokens.Space.s5) {
            ThingGlyph(symbol: "waveform", color: tint, size: 44)
            VStack(alignment: .leading, spacing: KitTokens.Space.s2) {
                Text("Voice").font(WorkbenchStyle.title).foregroundStyle(p.text.color)
                HStack(spacing: KitTokens.Space.s4) {
                    Text("Hears with").font(WorkbenchStyle.body).foregroundStyle(p.textMuted.color)
                    WorkbenchTag(text: view.active.stt ?? "none", color: view.active.stt == nil ? p.warn.color : p.good.color)
                    Text("speaks with").font(WorkbenchStyle.body).foregroundStyle(p.textMuted.color)
                    WorkbenchTag(text: view.active.tts ?? "none", color: view.active.tts == nil ? p.warn.color : p.good.color)
                    if let voice = view.active.voice {
                        // The name from the engine's list when it has one; an id like 590e544b-… says nothing.
                        Text(model.voices.first(where: { $0.id == voice })?.label ?? voice).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(WorkbenchStyle.valueColor("string")).lineLimit(1)
                    }
                }
                HStack(spacing: KitTokens.Space.s3) {
                    Text("One choice for every project. In a chat,").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                    BoundKey(action: "lucaChat.voice", tint: tint)
                    Text("talks.").font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                }
            }
            Spacer(minLength: 0)
            action(model.playing ? "Speaking" : "Play a sample", "play.fill", tint, key: "lucaVoice.play", busy: model.playing) { model.play() }
        }
    }

    /// `voice:` in settings.yml is sent with every voice socket, so it wins.
    @ViewBuilder
    private func overrideWarning(_ view: WorkbenchVoiceSetup) -> some View {
        let set = [("stt", model.overrides.stt), ("tts", model.overrides.tts), ("voice", model.overrides.voice)].compactMap { name, value in value.map { "\(name): \($0)" } }
        if !set.isEmpty {
            WorkbenchCard(tint: p.warn.color) {
                Label("voice: in settings.yml sets \(set.joined(separator: ", ")). It wins over the choice here. Take it out of settings.yml to use this tile's choice.", systemImage: "exclamationmark.triangle.fill")
                    .font(WorkbenchStyle.body).foregroundStyle(p.warn.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// The engine's own voices, read from its API: a card picks one, the
    /// play button hears it first.
    private func voicesSection(_ view: WorkbenchVoiceSetup, tts: String) -> some View {
        let color = p.syntax.string.color
        let matching = VoiceSetupContent.matching(model.voices, model.voiceFilter)
        let shown = Array(matching.prefix(VoiceSetupContent.shownVoiceLimit))
        let note = model.voicesLoading ? "asking \(tts)…"
            : model.voices.isEmpty ? (model.voicesError ?? "")
            : model.voiceFilter.isEmpty ? "\(model.voices.count) from \(tts)'s API"
            : "\(matching.count) of \(model.voices.count) match \"\(model.voiceFilter)\""
        return VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
            HStack(spacing: KitTokens.Space.s4) {
                WorkbenchSectionTitle(title: "Voices", note: note, count: nil, color: color)
                if model.voicesLoading { ProgressView().controlSize(.small) }
                if !model.voices.isEmpty {
                    action(model.voiceFilter.isEmpty ? "Filter" : "Filter: \(model.voiceFilter)", "line.3.horizontal.decrease.circle", color, key: "lucaVoice.filter") { model.askFilter() }
                }
                action("All voices", "list.bullet", color, key: "lucaVoice.voice") { model.pickVoice() }
            }
            if !shown.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: KitTokens.Space.s4, alignment: .top)], alignment: .leading, spacing: KitTokens.Space.s4) {
                    ForEach(shown, id: \.id) { voice in
                        let inUse = voice.id == view.active.voice
                        HStack(spacing: KitTokens.Space.s3) {
                            Button { model.chooseVoice(voice) } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(voice.label).font(WorkbenchStyle.body).foregroundStyle(inUse ? p.good.color : p.text.color).lineLimit(1)
                                    if voice.label != voice.id {
                                        Text(voice.id).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.textFaint.color).lineLimit(1).truncationMode(.middle)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button { model.play(voice: voice.id) } label: {
                                if model.playingVoice == voice.id { ProgressView().controlSize(.small) }
                                else { Image(systemName: "play.circle").foregroundStyle(color) }
                            }
                            .buttonStyle(.plain)
                            .disabled(model.playing)
                            .help("Hear \(voice.label)")
                        }
                        .padding(.horizontal, KitTokens.Space.s4)
                        .padding(.vertical, KitTokens.Space.s3)
                        .background(RoundedRectangle(cornerRadius: KitTokens.Radius.sm).fill(inUse ? p.good.color.opacity(0.12) : p.inset.color))
                        .overlay(RoundedRectangle(cornerRadius: KitTokens.Radius.sm).stroke(inUse ? p.good.color.opacity(0.6) : .clear))
                    }
                }
                if matching.count > shown.count {
                    Text("\(matching.count - shown.count) more. Filter them, or see all in the palette.")
                        .font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                }
            }
        }
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "ready": return p.good.color
        case "needs key": return p.warn.color
        case "not running": return p.info.color
        default: return p.textFaint.color
        }
    }

    private func engines(_ view: WorkbenchVoiceSetup, kind: String, title: String, note: String, key: String) -> some View {
        let active = kind == "stt" ? view.active.stt : view.active.tts
        return VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
            HStack(spacing: KitTokens.Space.s4) {
                WorkbenchSectionTitle(title: title, note: note, count: nil, color: kind == "stt" ? p.syntax.function.color : tint)
                action("Choose", "checkmark.circle", kind == "stt" ? p.syntax.function.color : tint, key: key) { model.chooseEngine(kind) }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 280), spacing: WorkbenchStyle.Gap.row, alignment: .top)], alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
                ForEach(view.engines(kind), id: \.key) { engine in
                    let inUse = engine.id == active || (engine.id == "whisper-cli" && active?.hasPrefix("whisper-cli:") == true)
                    Button { model.use(engine) } label: {
                        WorkbenchCard(tint: inUse ? p.good.color : statusColor(engine.status), padding: KitTokens.Space.s5) {
                            VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                                HStack(spacing: KitTokens.Space.s4) {
                                    Circle().fill(statusColor(engine.status)).frame(width: 10, height: 10)
                                    Text(engine.label).font(WorkbenchStyle.heading).foregroundStyle(p.text.color).lineLimit(1)
                                    Spacer(minLength: 0)
                                    if inUse { WorkbenchTag(text: "in use", color: p.good.color) }
                                    WorkbenchTag(text: engine.status, color: statusColor(engine.status))
                                }
                                HStack(spacing: KitTokens.Space.s3) {
                                    Text(engine.id).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(WorkbenchStyle.keyColor)
                                    if engine.configured {
                                        WorkbenchTag(text: "this Mac", color: WorkbenchStyle.originColor("home"))
                                    }
                                }
                                Text(engine.statusText).font(WorkbenchStyle.meta).foregroundStyle(p.textFaint.color)
                                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                                HStack(spacing: KitTokens.Space.s3) {
                                    if engine.keyEnv != nil {
                                        small(engine.status == "needs key" ? "Add key" : "Replace key", "key.fill", p.warn.color) { model.askKey(engine.id, label: engine.label) }
                                    }
                                    if engine.status != "ready", let guide = view.guides.first(where: { $0.id == engine.guide }) {
                                        small(guide.terminal != nil ? "Install" : guide.link.title, guide.terminal != nil ? "arrow.down.circle" : "arrow.up.right.square", p.info.color) {
                                            if guide.terminal != nil { model.get(guide) } else { model.open(guide.link.url) }
                                        }
                                    }
                                    if engine.configured {
                                        small("Remove", "trash", p.textMuted.color) { model.remove(engine) }
                                    }
                                }
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func guides(_ view: WorkbenchVoiceSetup) -> some View {
        VStack(alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
            HStack(spacing: KitTokens.Space.s4) {
                WorkbenchSectionTitle(title: "Get more engines", note: "hosted with a key, an app, or a server you run", count: nil, color: p.info.color)
                action("Get one", "plus.circle", p.info.color, key: "lucaVoice.get") { model.pickGuide() }
                action("Add a server", "server.rack", p.syntax.number.color, key: "lucaVoice.add") { model.addServer() }
                action("Save a key", "key.fill", p.warn.color, key: "lucaVoice.key") { model.pickKey() }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: WorkbenchStyle.Gap.row, alignment: .top)], alignment: .leading, spacing: WorkbenchStyle.Gap.row) {
                ForEach(view.guides) { guide in
                    WorkbenchCard(tint: guide.ready ? p.good.color : p.info.color, padding: KitTokens.Space.s5) {
                        VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                            HStack(spacing: KitTokens.Space.s4) {
                                Text(guide.label).font(WorkbenchStyle.heading).foregroundStyle(p.text.color)
                                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                                if guide.ready { WorkbenchTag(text: "set up", color: p.good.color) }
                                WorkbenchTag(text: guide.kinds.map { $0 == "stt" ? "hears" : "speaks" }.joined(separator: " + "), color: p.textMuted.color)
                            }
                            Text(guide.summary).font(WorkbenchStyle.meta).foregroundStyle(p.textMuted.color)
                                .fixedSize(horizontal: false, vertical: true)
                            if let command = guide.command {
                                Text(command).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.syntax.number.color).textSelection(.enabled)
                            }
                            HStack(spacing: KitTokens.Space.s3) {
                                small(guide.link.title, "arrow.up.right.square", p.info.color) { model.open(guide.link.url) }
                                if guide.terminal != nil { small("Install", "arrow.down.circle", p.syntax.number.color) { model.get(guide) } }
                                if guide.keyEnv != nil { small("Paste key", "key.fill", p.warn.color) { model.askKey(guide.id, label: guide.label) } }
                                if guide.needs == "server" { small("Add by URL", "plus", p.good.color) { model.addServer(kind: guide.kinds.first) } }
                            }
                        }
                    }
                }
            }
        }
    }

    private func files(_ view: WorkbenchVoiceSetup) -> some View {
        WorkbenchSection(title: "Where it is kept", color: p.textMuted.color) {
            VStack(alignment: .leading, spacing: KitTokens.Space.s3) {
                row("Servers and keys", view.configFile)
                row("The choice", view.preferencesFile)
            }
        }
    }

    private func row(_ label: String, _ path: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: KitTokens.Space.s4) {
            Text(label).font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold)).foregroundStyle(p.textMuted.color)
                .frame(width: 130, alignment: .leading)
            Text(path).font(WorkbenchStyle.code(KitTokens.TypeScale.xs)).foregroundStyle(p.textBody.color).textSelection(.enabled)
        }
    }

    private func action(_ title: String, _ symbol: String, _ color: Color, key: String, busy: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            HStack(spacing: KitTokens.Space.s3) {
                if busy { ProgressView().controlSize(.small) } else { Image(systemName: symbol) }
                Text(title)
            }
            .font(WorkbenchStyle.ui(KitTokens.TypeScale.xs, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, KitTokens.Space.s5)
            .padding(.vertical, KitTokens.Space.s3)
            .background(Capsule().fill(color.opacity(0.14)))
            .overlay(Capsule().stroke(color.opacity(0.5)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .keyBadge(key)
    }

    private func small(_ title: String, _ symbol: String, _ color: Color, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Label(title, systemImage: symbol).font(WorkbenchStyle.caption()).foregroundStyle(color)
                .padding(.horizontal, KitTokens.Space.s4).padding(.vertical, KitTokens.Space.s2)
                .background(Capsule().stroke(color.opacity(0.5)))
                .lineLimit(1)
        }
        .buttonStyle(.plain)
    }
}
