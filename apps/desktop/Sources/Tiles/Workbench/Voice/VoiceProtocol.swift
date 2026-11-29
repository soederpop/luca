import Foundation

// The luca voice wire protocol. The TypeScript side is src/voice/protocol.ts
// in the luca repo; change both together. Binary frames carry a 24-byte
// header: version u8, kind u8, turn id (16 bytes), sample rate u32 LE,
// flags u16 LE, then PCM16 LE mono samples.

let voiceProtocolVersion = 1
let voiceInputSampleRate = 16_000
private let voiceFrameHeaderBytes = 24

enum VoiceState: String {
    case idle, listening, transcribing, thinking, speaking, error
}

enum VoiceFrameKind: UInt8 {
    case inputPCM = 0x01
    case outputPCM = 0x02
}

struct VoiceFrame: Equatable {
    let kind: VoiceFrameKind
    let turnId: UUID
    let sampleRate: Int
    let flags: UInt16
    let pcm: Data
}

enum VoiceProtocolError: Error, Equatable {
    case shortFrame
    case unsupportedVersion(UInt8)
    case unknownKind(UInt8)
    case invalidSampleRate
    case invalidPCM
}

func encodeVoiceFrame(_ frame: VoiceFrame) throws -> Data {
    guard frame.sampleRate > 0, frame.sampleRate <= Int(UInt32.max) else { throw VoiceProtocolError.invalidSampleRate }
    guard frame.pcm.count.isMultiple(of: 2) else { throw VoiceProtocolError.invalidPCM }
    var result = Data(capacity: voiceFrameHeaderBytes + frame.pcm.count)
    result.append(UInt8(voiceProtocolVersion))
    result.append(frame.kind.rawValue)
    withUnsafeBytes(of: frame.turnId.uuid) { result.append(contentsOf: $0) }
    var rate = UInt32(frame.sampleRate).littleEndian
    withUnsafeBytes(of: &rate) { result.append(contentsOf: $0) }
    var flags = frame.flags.littleEndian
    withUnsafeBytes(of: &flags) { result.append(contentsOf: $0) }
    result.append(frame.pcm)
    return result
}

func decodeVoiceFrame(_ input: Data) throws -> VoiceFrame {
    // Index from zero whatever slice we were handed.
    let data = Data(input)
    guard data.count >= voiceFrameHeaderBytes else { throw VoiceProtocolError.shortFrame }
    guard data[0] == voiceProtocolVersion else { throw VoiceProtocolError.unsupportedVersion(data[0]) }
    guard let kind = VoiceFrameKind(rawValue: data[1]) else { throw VoiceProtocolError.unknownKind(data[1]) }
    let b = [UInt8](data[2..<18])
    let turnId = UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    let sampleRate = data.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: 18, as: UInt32.self).littleEndian) }
    guard sampleRate > 0 else { throw VoiceProtocolError.invalidSampleRate }
    let flags = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 22, as: UInt16.self).littleEndian }
    let pcm = data.subdata(in: voiceFrameHeaderBytes..<data.count)
    guard pcm.count.isMultiple(of: 2) else { throw VoiceProtocolError.invalidPCM }
    return VoiceFrame(kind: kind, turnId: turnId, sampleRate: sampleRate, flags: flags, pcm: pcm)
}

/// The host's turn ids are lowercase uuids.
extension UUID {
    var voiceId: String { uuidString.lowercased() }
}
