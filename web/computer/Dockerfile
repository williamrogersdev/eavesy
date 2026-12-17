FROM debian:bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libreoffice-impress libreoffice-calc libreoffice-writer python3-uno python3-pil xvfb scrot xdotool fonts-liberation2 openbox \
    && rm -rf /var/lib/apt/lists/* && useradd --create-home desk
ENV HOME=/home/desk DISPLAY=:99 LANG=C.UTF-8 SAL_USE_VCLPLUGIN=gen
COPY desktop.py smoke.py /opt/
USER desk
WORKDIR /home/desk
EXPOSE 8080
CMD ["python3", "/opt/desktop.py"]
