FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MPLBACKEND=Agg \
    HOME=/tmp \
    MPLCONFIGDIR=/tmp/mpl

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*

ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
RUN python -m pip install --no-cache-dir -i "$PIP_INDEX_URL" \
        numpy \
        pillow \
        matplotlib \
    && python -m pip check

COPY sitecustomize.py /usr/local/lib/python3.11/site-packages/sitecustomize.py
COPY run.py /opt/superagent/run.py

RUN mkdir -p /work && chmod 1777 /work
WORKDIR /work
USER 1000:1000
