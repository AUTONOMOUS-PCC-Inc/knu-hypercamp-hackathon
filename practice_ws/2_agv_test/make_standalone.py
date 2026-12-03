"""standalone.js 를 다시 만듭니다.

index.html 을 더블클릭(file://)으로 열면 브라우저가 js/*.js 모듈과 3D 모델 파일 읽기를 막습니다.
그래서 같은 내용을 standalone.js 한 파일에 담아 두고, 그 경우에만 대신 읽습니다.
js/app.js, js/sim.js, assets/ 의 모델을 고친 뒤에는 이 스크립트를 다시 실행하세요.

    python make_standalone.py
"""
import base64
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(HERE, "assets", "industrial_-_3d_agv__trolley_-_omrom")


def read(*parts):
    with open(os.path.join(HERE, *parts), encoding="utf-8") as f:
        return f.read()


def data_uri(path, mime):
    with open(path, "rb") as f:
        return f"data:{mime};base64," + base64.b64encode(f.read()).decode()


gltf = json.loads(read("assets", "industrial_-_3d_agv__trolley_-_omrom", "scene.gltf"))
for buffer in gltf["buffers"]:
    buffer["uri"] = data_uri(os.path.join(MODEL_DIR, buffer["uri"]), "application/octet-stream")
for image in gltf.get("images", []):
    ext = os.path.splitext(image["uri"])[1].lstrip(".").lower().replace("jpg", "jpeg")
    image["uri"] = data_uri(os.path.join(MODEL_DIR, image["uri"]), f"image/{ext}")

bundle = {
    "sim": read("js", "sim.js"),
    "app": read("js", "app.js"),
    "gltf": json.dumps(gltf, ensure_ascii=False, separators=(",", ":")),
}

out = os.path.join(HERE, "standalone.js")
with open(out, "w", encoding="utf-8", newline="\n") as f:
    f.write("// 자동 생성 파일입니다. 직접 고치지 말고 make_standalone.py 를 다시 실행하세요.\n")
    f.write("// js/sim.js, js/app.js, AGV 모델(scene.gltf + scene.bin)의 사본이 들어 있습니다.\n")
    f.write("window.GTP_STANDALONE = " + json.dumps(bundle, ensure_ascii=False) + ";\n")
print(f"standalone.js {os.path.getsize(out) / 1e6:.1f} MB")
