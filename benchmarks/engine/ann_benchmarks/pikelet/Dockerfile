# ann-benchmarks' own base image, built locally by its install.py; it is not
# published to a registry, so it has no digest to pin.
FROM ann-benchmarks

ARG PIKELET_REV=ba41d1f

RUN apt-get update \
    && apt-get install -y --no-install-recommends git g++ python3-dev \
    && rm -rf /var/lib/apt/lists/*
RUN printf '%s\n' 'pybind11==3.1.0 --hash=sha256:b8488090f8acffbcb6b5d6a85571a6827a0a2981ffb75e5a0b27b87c4a6b7dd0' > /tmp/requirements.txt \
    && pip install --no-cache-dir --only-binary :all: --require-hashes -r /tmp/requirements.txt \
    && rm /tmp/requirements.txt

RUN git clone https://github.com/mcn92/pikelet.git /opt/pikelet \
    && cd /opt/pikelet \
    && git checkout "${PIKELET_REV}" \
    && c++ -O3 -DNDEBUG -std=c++17 -shared -fPIC \
       -DPIKELET_ENABLE_AVX2_SIMD -mavx2 -mfma \
       $(python3 -m pybind11 --includes) \
       -Isrc benchmarks/engine/vibe/pikelet_py.cpp \
       -o "$(python3 -c 'import sysconfig; print(sysconfig.get_paths()["platlib"] + "/pikelet_py" + sysconfig.get_config_var("EXT_SUFFIX"))')"

RUN python3 -c "import pikelet_py; assert hasattr(pikelet_py, 'PikeletIndex')"
