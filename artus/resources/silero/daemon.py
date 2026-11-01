# Постоянный процесс синтеза Silero (v5.6, ONNX): строка запроса → WAV-файл.
# Протокол: одна JSON-строка в stdin {"text": "...", "out": "путь.wav", "speaker": "baya"}
# → одна JSON-строка в stdout {"ok": true, "wav": "..."} / {"ok": false, "error": "..."}
import json
import sys

sys.stdout.reconfigure(line_buffering=True)

from silero_onnx.engine import SileroTTS  # noqa: E402

model_dir = sys.argv[1] if len(sys.argv) > 1 else None

tts = SileroTTS(model_dir=model_dir or None)
print(json.dumps({"ready": True, "speakers": list(tts.speakers)}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        out = req["out"]
        wav_path = tts.synthesize_to_file(
            req["text"], out, speaker=req.get("speaker", "xenia"))
        print(json.dumps({"ok": True, "wav": str(wav_path)}), flush=True)
    except SystemExit as e:
        print(json.dumps({"ok": False, "error": str(e)}), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": repr(e)}), flush=True)
