#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -f pds.env ]; then
	umask 077
	key=$(openssl ecparam -name secp256k1 -genkey -noout -outform DER | tail -c +8 | head -c 32 | od -An -tx1 | tr -d ' \n')
	cat >pds.env <<-END
		PDS_JWT_SECRET=$(openssl rand -hex 16)
		PDS_DPOP_SECRET=$(openssl rand -hex 32)
		PDS_ADMIN_PASSWORD=$(openssl rand -hex 16)
		PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$key
	END
fi
exec docker compose up -d --wait --wait-timeout 180 "$@"
