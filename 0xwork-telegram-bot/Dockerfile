FROM python:3.11-slim

# Install node + npm (for 0xwork CLI)
RUN apt-get update \
  && apt-get install -y --no-install-recommends nodejs npm \
  && rm -rf /var/lib/apt/lists/*

# Install 0xWork CLI
RUN npm install -g @0xwork/sdk

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY . ./

ENV PYTHONUNBUFFERED=1

CMD ["python", "main.py"]
