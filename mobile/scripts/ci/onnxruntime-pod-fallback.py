#!/usr/bin/env python3
"""Use Microsoft's signed-package mirror when the ONNX CocoaPods CDN TLS fails.

The pinned SHA-512 is from NuGet's official catalog entry for
Microsoft.ML.OnnxRuntime 1.18.0. The native Mentra SDK currently requires
onnxruntime-c 1.18.0. This script only runs after pod install reports the
known certificate hostname mismatch for download.onnxruntime.ai.
"""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import urllib.request
import zipfile


VERSION = "1.18.0"
URL = (
    "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/"
    f"{VERSION}/microsoft.ml.onnxruntime.{VERSION}.nupkg"
)
EXPECTED_SHA512 = "+4j8Pus9wTLQ0YIM4PuCQbSdXULI9+/vHrCScnhUKO4wuMWkZ0KNS4DJ9wIr2jL4Yco7CAKGFODcEQ38Kd2Tjg=="
MARKER = "# Companion ONNX Runtime NuGet fallback"
POD_LINE = "  pod 'onnxruntime-c', :path => 'vendor/onnxruntime-c'"
TARGET = re.compile(r"^(target ['\"][^'\"]+['\"] do)[ \t]*$", re.MULTILINE)
FRAMEWORK = "runtimes/ios/native/onnxruntime.xcframework"


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: onnxruntime-pod-fallback.py path/to/Podfile")
    podfile = Path(sys.argv[1]).resolve()
    contents = podfile.read_text()
    if MARKER not in contents and not TARGET.search(contents):
        raise SystemExit(f"No Expo target found in {podfile}")

    podspec_path = Path(__file__).with_name("onnxruntime-c-1.18.0.podspec.json")
    podspec = json.loads(podspec_path.read_text())
    if podspec["name"] != "onnxruntime-c" or podspec["version"] != VERSION:
        raise SystemExit("The local ONNX podspec does not match the pinned NuGet version")

    vendor = podfile.parent / "vendor" / "onnxruntime-c"
    with tempfile.TemporaryDirectory(prefix="mentra-onnx-") as tmp:
        archive = Path(tmp) / "onnxruntime.nupkg"
        cached = os.environ.get("MENTRA_ONNX_NUPKG")
        if cached:
            shutil.copyfile(cached, archive)
        else:
            request = urllib.request.Request(URL, headers={"User-Agent": "CI-Mentra-iOS-build"})
            with urllib.request.urlopen(request, timeout=120) as response, archive.open("wb") as output:
                shutil.copyfileobj(response, output)

        digest = hashlib.sha512()
        with archive.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        actual = base64.b64encode(digest.digest()).decode()
        if actual != EXPECTED_SHA512:
            raise SystemExit(f"NuGet package SHA-512 mismatch: {actual}")

        stage = Path(tmp) / "extract"
        with zipfile.ZipFile(archive) as package:
            members = [
                name
                for name in package.namelist()
                if name == "LICENSE" or name.startswith(f"{FRAMEWORK}/")
            ]
            if not members or "LICENSE" not in members:
                raise SystemExit("NuGet package lacks ONNX iOS framework or license")
            package.extractall(stage, members)

        framework = stage / FRAMEWORK
        headers = framework / "ios-arm64" / "onnxruntime.framework" / "Headers"
        if not (framework / "Info.plist").is_file() or not (headers / "onnxruntime_c_api.h").is_file():
            raise SystemExit("NuGet package lacks the expected iOS framework and headers")

        if vendor.exists():
            shutil.rmtree(vendor)
        vendor.mkdir(parents=True)
        shutil.move(str(framework), str(vendor / "onnxruntime.xcframework"))
        shutil.copy2(stage / "LICENSE", vendor / "LICENSE")
        shutil.copytree(
            vendor / "onnxruntime.xcframework" / "ios-arm64" / "onnxruntime.framework" / "Headers",
            vendor / "Headers",
        )
        shutil.copy2(podspec_path, vendor / "onnxruntime-c.podspec.json")

    if MARKER not in contents:
        contents = TARGET.sub(r"\1\n  " + MARKER + "\n" + POD_LINE, contents, count=1)
        podfile.write_text(contents)
    print(f"Using verified ONNX Runtime {VERSION} NuGet package from {URL}")


if __name__ == "__main__":
    main()
