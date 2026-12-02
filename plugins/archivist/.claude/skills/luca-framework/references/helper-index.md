# Helper Index

Every built-in helper in the luca container. Run `luca describe <name>` for full docs on any of them, or search by meaning with `luca describe --query "..."`.

| Name | Kind | Category | Stability | Description |
|------|------|----------|-----------|-------------|
| `assistant` | feature | ai-assistants | core | An Assistant is a combination of a system prompt and tool calls that has a conversation with an LLM. |
| `assistantDelegator` | feature | ai-assistants | experimental | Gives an assistant bounded tools for forks, named specialists, and parallel research. |
| `assistantsManager` | feature | ai-assistants | core | Discovers and manages assistant definitions by looking for subdirectories in two locations: ~/.luca/assistants/ and cwd/assistants/. |
| `browserUse` | feature | media-browser | experimental | Browser automation over the Chrome DevTools Protocol, in-process. |
| `canvasHost` | feature | ui-output | experimental | No description provided |
| `cipherSocial` | feature | media-browser | experimental | Cipher P2P feature — connects a Luca agent to the Cipher encrypted social network. |
| `claudeCode` | feature | agent-wrappers | stable | Claude Code CLI wrapper feature. |
| `claudeController` | feature | agent-wrappers | stable | Multi-session spawner for interactive Claude Code workers. |
| `cloudflare` | feature | networking | experimental | Deploys luca projects to Cloudflare with nothing but an API token. |
| `codingTools` | feature | ai-assistants | stable | Shell primitives for AI coding assistants: rg, ls, cat, sed, awk. |
| `containerLink` | feature | system | stable | ContainerLink (Node-side) — WebSocket host for remote web containers. |
| `contentDb` | feature | data-storage | core | Provides access to a Contentbase Collection for a folder of structured markdown files. |
| `conversation` | feature | ai-assistants | stable | A self-contained conversation with OpenAI that supports streaming, tool calling, and message state management. |
| `conversationHistory` | feature | ai-assistants | stable | Persists conversations to disk using the diskCache feature (cacache). |
| `decisions` | feature | ai-assistants | experimental | Ask a local decision model (Ollama `nimble` / `tev1` over the Jev-style `/v1/systemone` endpoint) several typed questions about one piece of input in a single forward pass. |
| `desktopCanvas` | feature | ui-output | experimental | No description provided |
| `diskCache` | feature | data-storage | core | File-backed key-value cache built on top of the cacache library (the same store that powers npm). |
| `dns` | feature | networking | stable | The Dns feature provides structured DNS lookups by wrapping the `dig` CLI. |
| `docker` | feature | dev-tools | stable | Docker CLI interface feature for managing containers, images, and executing Docker commands. |
| `docsReader` | feature | content-nlp | stable | The DocsReader feature is an AI Assisted wrapper around a ContentDB feature. |
| `downloader` | feature | media-browser | stable | A feature that provides file downloading capabilities from URLs. |
| `fileManager` | feature | filesystem | core | The FileManager feature creates a database-like, in-memory index of all of the files in the project, provides metadata about these files, and can watch for changes to them. |
| `fileTools` | feature | ai-assistants | stable | Curated file-system and code-search tools for AI assistants. |
| `fs` | feature | filesystem | core | The FS feature provides methods for interacting with the file system, relative to the container's cwd. |
| `git` | feature | dev-tools | core | The Git feature provides utilities for interacting with Git repositories. |
| `googleAuth` | feature | google-workspace | stable | Google authentication feature supporting OAuth2 browser flow and service account auth. |
| `googleCalendar` | feature | google-workspace | stable | Google Calendar feature for listing calendars and reading events. |
| `googleDocs` | feature | google-workspace | stable | Google Docs feature for reading documents and converting them to Markdown. |
| `googleDrive` | feature | google-workspace | stable | Google Drive feature for listing, searching, browsing, and downloading files. |
| `googleMail` | feature | google-workspace | stable | Google Mail feature for searching, reading, and watching Gmail messages. |
| `googleSheets` | feature | google-workspace | stable | Google Sheets feature for reading spreadsheet data as JSON, CSV, or raw arrays. |
| `grep` | feature | filesystem | core | The Grep feature provides utilities for searching file contents using ripgrep (rg) or grep. |
| `helpers` | feature | system | core | The Helpers feature is a unified gateway for discovering and registering project-level helpers from conventional folder locations. |
| `hermesAgent` | feature | agent-wrappers | stable | Hermes Agent CLI wrapper feature. |
| `ink` | feature | ui-output | stable | Ink Feature — React-powered Terminal UI via Ink Exposes the Ink library (React for CLIs) through the container so any feature, script, or application can build rich terminal user interfaces using React components rendered directly in the terminal. |
| `internetMail` | feature | networking | experimental | Internet Mail Feature — standards-based email over IMAP and SMTP Any mailbox that speaks IMAP and SMTP, with host/port presets for iCloud, Gmail, Fastmail, Outlook, and Yahoo. |
| `introspectionScanner` | feature | system | core | Scans TypeScript files for Helper classes and generates introspection data using AST analysis |
| `ipcSocket` | feature | networking | stable | IpcSocket Feature - Inter-Process Communication via Unix Domain Sockets This feature provides robust IPC (Inter-Process Communication) capabilities using Unix domain sockets. |
| `jsonTree` | feature | content-nlp | stable | JsonTree Feature - A powerful JSON file tree loader and processor This feature provides functionality to recursively load JSON files from a directory structure and build a hierarchical tree representation. |
| `llamaServer` | feature | ai-assistants | experimental | Downloads, supervises, and health-checks local `llama-server` processes — luca's local inference substrate. |
| `manualSession` | feature | ai-assistants | experimental | No description provided |
| `manuals` | feature | ai-assistants | experimental | No description provided |
| `markdownModels` | feature | data-storage | core | Workspace content models, next to the project's own `docs/models.ts`. |
| `mcpBridge` | feature | ai-assistants | stable | Bridges MCP servers (local stdio or remote Streamable HTTP) to Luca assistants by discovering their tools and exposing them as first-class assistant tool calls. |
| `memory` | feature | ai-assistants | stable | Semantic memory storage and retrieval for AI agents. |
| `modelProviders` | feature | ai-assistants | core | Resolve model provider profiles and route requests to provider transports. |
| `needle` | feature | ai-assistants | experimental | Downloads and supervises local `needle` servers — Cactus Compute's tiny (35MB weights, <1MB engine, ~75MB resident) foundation model for tool calling, structured extraction, and routing. |
| `networking` | feature | networking | stable | The Networking feature provides utilities for network-related operations. |
| `nlp` | feature | content-nlp | stable | The NLP feature provides natural language processing utilities for parsing utterances into structured data. |
| `openaiCodex` | feature | agent-wrappers | stable | OpenAI Codex CLI wrapper feature. |
| `openapi` | feature | ai-assistants | stable | Load and inspect OpenAPI specs, convert endpoints to OpenAI tool/function definitions |
| `opener` | feature | media-browser | stable | The Opener feature opens files, URLs, desktop applications, and code editors. |
| `os` | feature | system | core | The OS feature provides access to operating system utilities and information. |
| `packageFinder` | feature | dev-tools | stable | PackageFinder Feature - Comprehensive package discovery and analysis tool This feature provides powerful capabilities for discovering, indexing, and analyzing npm packages across the entire project workspace. |
| `postgres` | feature | data-storage | stable | Postgres feature for safe SQL execution through Bun's native SQL client. |
| `prettier` | feature | dev-tools | stable | The Prettier feature formats TypeScript, Markdown, and YAML source with prettier's standalone engine. |
| `proc` | feature | process | core | The ChildProcess feature provides utilities for executing external processes and commands. |
| `processManager` | feature | process | stable | Manages long-running child processes with tracking, events, and automatic cleanup. |
| `python` | feature | dev-tools | stable | The Python VM feature provides Python virtual machine capabilities for executing Python code. |
| `redis` | feature | data-storage | stable | Redis feature for shared state and pub/sub communication between container instances. |
| `repl` | feature | system | stable | REPL feature — provides an interactive read-eval-print loop with tab completion and history. |
| `runpod` | feature | system | experimental | RunPod feature — manage GPU cloud pods, templates, volumes, and SSH connections via the RunPod REST API. |
| `scheduler` | feature | process | stable | In-process task scheduler: recurring intervals, cron expressions, and one-shot timers as named, observable, stoppable tasks — plus the daemon lifecycle (`run()`) that keeps a long-running command alive until SIGINT/SIGTERM. |
| `screenCapture` | feature | media-browser | experimental | The ScreenCapture feature takes screenshots and screen recordings on macOS. |
| `secureShell` | feature | process | stable | SecureShell Feature -- SSH command execution and SCP file transfers. |
| `semanticSearch` | feature | content-nlp | experimental | Semantic search feature providing BM25 keyword search, vector similarity search, and hybrid search with Reciprocal Rank Fusion over a SQLite-backed index. |
| `services` | feature | process | experimental | Register programs to start at login and stay running, using the OS's own supervisor. |
| `skillsLibrary` | feature | content-nlp | stable | Manages a registry of skill locations — folders containing SKILL.md files. |
| `socketRepl` | feature | system | stable | Socket REPL — a WebSocket-powered interactive read-eval-print loop. |
| `sqlite` | feature | data-storage | core | SQLite feature for safe SQL execution through Bun's native sqlite binding. |
| `store` | feature | data-storage | stable | Store Feature — durable, cross-process JSON state with safe concurrent updates THE blessed answer to "two luca processes need to share state." Every `luca <command>` invocation is a separate process: a server and its `--stats` sibling, a fleet manager and its `stop` command, a watcher and a reporter — none of them share memory. |
| `tailscale` | feature | networking | experimental | Wraps the `tailscale` CLI so the tailnet becomes typed, observable container state. |
| `telegram` | feature | media-browser | stable | Telegram bot feature powered by grammY. |
| `telnyxConnector` | feature | ai-assistants | experimental | Bridges a local Luca assistant to Telnyx AI by exposing tool handlers as HTTP endpoints and creating a mirrored Telnyx assistant with webhook bindings. |
| `tmux` | feature | process | stable | Tmux session manager for controlling coding assistants and long-running CLI tools. |
| `transpiler` | feature | dev-tools | core | Transpile TypeScript, TSX, and JSX to JavaScript at runtime using Bun's built-in transpiler. |
| `tts` | feature | media-browser | experimental | TTS feature — synthesizes text to audio files via RunPod's Chatterbox Turbo endpoint. |
| `tunnel` | feature | networking | experimental | Puts a local server on a public https URL with a Cloudflare quick tunnel. |
| `typescript` | feature | dev-tools | stable | The typescript feature exposes the bundled TypeScript compiler for parsing source files and working with their ASTs — no install required, the compiler ships inside the luca binary. |
| `ui` | feature | ui-output | core | UI Feature - Interactive Terminal User Interface Builder Unified interface for building professional CLI experiences using chalk (colors/styles), figlet (ASCII art), and inquirer (interactive prompts). |
| `vault` | feature | system | stable | AES-256-GCM encryption with a per-project key that persists between runs. |
| `vm` | feature | dev-tools | core | The VM feature provides Node.js virtual machine capabilities for executing JavaScript code. |
| `voiceChat` | feature | media-browser | experimental | Realtime voice for any chat. |
| `voiceMode` | feature | ai-assistants | experimental | VoiceMode helper |
| `voiceProviders` | feature | media-browser | experimental | Picks and builds speech engines. |
| `whisperCli` | feature | media-browser | experimental | Local speech-to-text through the whisper.cpp CLI. |
| `yaml` | feature | ui-output | core | The YAML feature provides utilities for parsing and stringifying YAML data. |
| `yamlTree` | feature | content-nlp | stable | YamlTree Feature - A powerful YAML file tree loader and processor This feature provides functionality to recursively load YAML files from a directory structure and build a hierarchical tree representation. |
| `zeroshotClassifier` | feature | ai-assistants | experimental | Zero-shot text classifier backed by a local llama-server. |
| `chatServiceClient` | client | ai-assistants | experimental | Client for the `chatService` server. |
| `elevenlabs` | client | media-browser | experimental | ElevenLabs client — text-to-speech synthesis via the ElevenLabs REST API. |
| `graph` | client | networking | stable | GraphQL client that wraps RestClient with convenience methods for executing queries and mutations. |
| `openai` | client | ai-assistants | core | OpenAI client — wraps the OpenAI SDK for chat completions, responses API, embeddings, and image generation. |
| `rest` | client | networking | core | HTTP REST client built on top of axios. |
| `socketio` | client | networking | stable | Socket.IO client that bridges socket.io-client events to Luca's Helper event bus. |
| `speechToText` | client | media-browser | experimental | Speech-to-text over the OpenAI-compatible `POST /v1/audio/transcriptions` route. |
| `textToSpeech` | client | media-browser | experimental | Text-to-speech over the OpenAI-compatible `POST /v1/audio/speech` route. |
| `voicebox` | client | media-browser | experimental | VoiceBox client — local TTS synthesis via VoiceBox.sh REST API (Qwen3-TTS). |
| `websocket` | client | networking | stable | WebSocket client that bridges raw WebSocket events to Luca's Helper event bus, providing a clean interface for sending/receiving messages, tracking connection state (`state.connected`, `state.reconnectAttempts`), and optional auto-reconnection with exponential backoff (base `reconnectInterval`, doubled per attempt, capped at 30s, up to `maxReconnectAttempts`). |
| `chatService` | server | ai-assistants | experimental | A chat server for luca assistants, composed of two smaller servers: an `express` server for REST routes and a `websocket` server attached to the same port. |
| `express` | server | networking | core | Express.js HTTP server with automatic endpoint mounting, CORS, and SPA history fallback. |
| `llmProxy` | server | ai-assistants | experimental | Runs a [LiteLLM proxy](https://docs.litellm.ai/docs/proxy/quick_start) in a docker container, exposing every configured backend — local GPU boxes running OpenAI-compatible servers, LM Studio, paid APIs like OpenAI and Anthropic — behind a single OpenAI-compatible endpoint on `http://localhost:<port>/v1`. |
| `mcp` | server | ai-assistants | core | MCP (Model Context Protocol) server for exposing tools, resources, and prompts to AI clients like Claude Code. |
| `websocket` | server | networking | stable | WebSocket server built on the `ws` library with optional JSON message framing. |

_Generated by `luca build-bootstrap` from live introspection data — do not edit by hand._
