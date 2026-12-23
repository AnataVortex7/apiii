# One container: apiii (Node + wapi) + tgstorage (Python), nginx on port 8000.
FROM node:20-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        python3 python3-pip python3-venv nginx poppler-utils ca-certificates && \
    rm -rf /var/lib/apt/lists/*

# Tailscale for the Machines page (tgstorage/machines.py starts it only while that page is in use)
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY --from=docker.io/tailscale/tailscale:stable /usr/local/bin/tailscale  /usr/local/bin/tailscale

WORKDIR /usr/src/app

# Node.js deps
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Python deps: wapi uses the system python, tgstorage has its own venv (different package versions)
COPY wapi/requirements.txt ./wapi/
RUN pip3 install --no-cache-dir -r wapi/requirements.txt --break-system-packages

COPY tg/requirements.txt ./tg/
RUN python3 -m venv /opt/tg-venv && \
    /opt/tg-venv/bin/pip install --no-cache-dir --upgrade pip setuptools wheel && \
    /opt/tg-venv/bin/pip install --no-cache-dir -r tg/requirements.txt && \
    (/opt/tg-venv/bin/pip install --no-cache-dir --only-binary=:all: cryptg TgCrypto-pyrofork || true)

COPY . .

COPY nginx.conf /etc/nginx/conf.d/default.conf
RUN rm -f /etc/nginx/sites-enabled/default

RUN mkdir -p /data /tmp/tg_dl /tmp/tgcache /tmp/tgup /var/tmp/tg_cache && \
    chmod -R 777 /data /tmp/tg_dl /tmp/tgcache /tmp/tgup /var/tmp/tg_cache && \
    sed -i 's/\r$//' start.sh && chmod +x start.sh

EXPOSE 8000

CMD ["/bin/bash", "start.sh"]
