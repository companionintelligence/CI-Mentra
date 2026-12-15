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
import subprocess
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
C_MARKER = "# Companion ONNX Runtime NuGet fallback"
OBJC_MARKER = "# Companion ONNX Runtime Objective-C source fallback"
C_POD_LINE = "pod 'onnxruntime-c', :path => 'vendor/onnxruntime-c'"
OBJC_POD_LINE = "pod 'onnxruntime-objc', :path => 'vendor/onnxruntime-objc'"
TARGET = re.compile(r"^(target ['\"][^'\"]+['\"] do)[ \t]*$", re.MULTILINE)
FRAMEWORK = "runtimes/ios/native/onnxruntime.xcframework"
OBJC_REPO = "https://github.com/microsoft/onnxruntime.git"
OBJC_COMMIT = "45737400a2f3015c11f005ed7603611eaed306a6"  # v1.18.0


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: onnxruntime-pod-fallback.py path/to/Podfile")
    podfile = Path(sys.argv[1]).resolve()
    contents = podfile.read_text()
    if not TARGET.search(contents):
        raise SystemExit(f"No Expo target found in {podfile}")

    podspec_path = Path(__file__).with_name("onnxruntime-c-1.18.0.podspec.json")
    podspec = json.loads(podspec_path.read_text())
    if podspec["name"] != "onnxruntime-c" or podspec["version"] != VERSION:
        raise SystemExit("The local ONNX podspec does not match the pinned NuGet version")
    objc_podspec_path = Path(__file__).with_name("onnxruntime-objc-1.18.0.podspec.json")
    objc_podspec = json.loads(objc_podspec_path.read_text())
    if objc_podspec["name"] != "onnxruntime-objc" or objc_podspec["version"] != VERSION:
        raise SystemExit("The local ONNX Objective-C podspec does not match the pinned version")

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

        source = Path(tmp) / "onnxruntime-source"
        subprocess.run(
            ["git", "clone", "--quiet", "--filter=blob:none", "--sparse", "--depth=1",
             "--branch", "v1.18.0", OBJC_REPO, str(source)],
            check=True,
        )
        subprocess.run(["git", "-C", str(source), "sparse-checkout", "set", "objectivec"], check=True)
        commit = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
        if commit != OBJC_COMMIT:
            raise SystemExit(f"ONNX Runtime Objective-C source commit mismatch: {commit}")
        objc_vendor = podfile.parent / "vendor" / "onnxruntime-objc"
        if objc_vendor.exists():
            shutil.rmtree(objc_vendor)
        objc_vendor.mkdir(parents=True)
        shutil.copytree(source / "objectivec", objc_vendor / "objectivec")
        license_bytes = subprocess.check_output(["git", "-C", str(source), "show", "HEAD:LICENSE"])
        (objc_vendor / "LICENSE").write_bytes(license_bytes)
        shutil.copy2(objc_podspec_path, objc_vendor / "onnxruntime-objc.podspec.json")

    additions = []
    if C_MARKER not in contents:
        additions += [C_MARKER, C_POD_LINE]
    if OBJC_MARKER not in contents:
        additions += [OBJC_MARKER, OBJC_POD_LINE]
    if additions:
        contents = TARGET.sub(r"\1\n  " + "\n  ".join(additions), contents, count=1)
        podfile.write_text(contents)
    print(f"Using verified ONNX Runtime {VERSION} NuGet package and Objective-C source at {OBJC_COMMIT}")


if __name__ == "__main__":
    main()
