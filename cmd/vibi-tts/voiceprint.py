#!/usr/bin/env python3
"""Speaker embeddings for the voice migration check.

usage: voiceprint.py [--model PATH] AUDIO...

Prints {"embeddings": [[...], ...]}: one unit-length CAM++ vector per file,
in argument order. The adapter compares them with a dot product.

This runs in its own interpreter (a venv with numpy and onnxruntime) so the
adapter stays on the standard library and does not hold the model in memory
between checks.
"""
import argparse
import json
import pathlib
import subprocess
import sys

import numpy as np
import onnxruntime as ort

RATE = 16000


def load(path: str) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "quiet", "-i", path, "-f", "s16le", "-ac", "1", "-ar", str(RATE), "-"],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, np.int16).astype(np.float32) / 32768


def mel_bank(n=80, nfft=512, lo=20.0, hi=8000.0) -> np.ndarray:
    def mel(f):
        return 1127 * np.log(1 + f / 700)

    lo_m, hi_m = mel(lo), mel(hi)
    points = lo_m + (hi_m - lo_m) * np.arange(n + 2) / (n + 1)
    freqs = mel(np.arange(nfft // 2 + 1) * RATE / nfft)
    bank = np.zeros((n, nfft // 2 + 1), np.float32)
    for i in range(n):
        left, centre, right = points[i], points[i + 1], points[i + 2]
        up = (freqs - left) / (centre - left)
        down = (right - freqs) / (right - centre)
        bank[i] = np.maximum(0, np.minimum(up, down)) * (freqs > left) * (freqs < right)
    return bank


BANK = mel_bank()
# Povey window, as Kaldi's fbank (which CAM++ was trained on) uses.
WINDOW = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(400) / 399)) ** 0.85


def fbank(x: np.ndarray) -> np.ndarray:
    count = 1 + (len(x) - 400) // 160
    if count < 1:
        raise ValueError("audio is too short")
    frames = np.stack([x[i * 160:i * 160 + 400] for i in range(count)])
    frames = frames - frames.mean(1, keepdims=True)
    frames = np.concatenate([frames[:, :1] * 0.03, frames[:, 1:] - 0.97 * frames[:, :-1]], 1)
    spectrum = np.abs(np.fft.rfft(frames * WINDOW, 512)) ** 2
    features = np.log(np.maximum(spectrum @ BANK.T, np.finfo(np.float32).eps))
    return (features - features.mean(0)).astype(np.float32)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--model",
        default=str(pathlib.Path(__file__).resolve().parent / "models" / "campplus_zh.onnx"),
    )
    parser.add_argument("audio", nargs="+")
    args = parser.parse_args()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    session = ort.InferenceSession(args.model, options, providers=["CPUExecutionProvider"])
    embeddings = []
    for path in args.audio:
        vector = session.run(None, {"x": fbank(load(path))[None]})[0][0]
        vector = vector / np.linalg.norm(vector)
        embeddings.append([round(float(v), 6) for v in vector])
    json.dump({"embeddings": embeddings}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
