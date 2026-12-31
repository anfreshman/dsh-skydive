"""Offline benchmark worker. Receives WAV bytes only, never expected phrases."""

import base64
import io
import json
from pathlib import Path
import sys
import wave

import numpy as np
import sherpa_onnx


def main():
    folder = Path(sys.argv[1])
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(folder / "model.int8.onnx"),
        tokens=str(folder / "tokens.txt"),
        num_threads=2, provider="cpu", language="auto", use_itn=True,
    )
    for line in sys.stdin:
        request = json.loads(line)
        if request == {"ready": True}:
            result = {"version": sherpa_onnx.__version__}
        else:
            audio = base64.b64decode(request["wav"], validate=True)
            with wave.open(io.BytesIO(audio), "rb") as wav:
                if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000):
                    raise ValueError("Expected mono PCM16 at 16 kHz")
                pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
            stream = recognizer.create_stream()
            stream.accept_waveform(16000, pcm.astype(np.float32) / 32768.0)
            recognizer.decode_stream(stream)
            result = {"text": stream.result.text}
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
