from __future__ import annotations

import base64
import json
import stat
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.exceptions import InvalidSignature

from .config import write_private


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def load_or_create_key(path: Path) -> ec.EllipticCurvePrivateKey:
    if path.exists():
        if path.is_symlink() or stat.S_IMODE(path.stat().st_mode) & 0o077:
            raise PermissionError("Node signing key must be a regular private file with mode 0600")
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
            raise ValueError("Node key must be an unencrypted P-256 private key")
        return key
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    write_private(path, pem.decode("ascii"))
    return key


def public_jwk(key: ec.EllipticCurvePrivateKey) -> dict[str, str]:
    numbers = key.public_key().public_numbers()
    return {
        "kty": "EC",
        "crv": "P-256",
        "x": _base64url(numbers.x.to_bytes(32, "big")),
        "y": _base64url(numbers.y.to_bytes(32, "big")),
        "use": "sig",
        "alg": "ES256",
    }


def sign_receipt(key: ec.EllipticCurvePrivateKey, receipt: dict[str, Any]) -> str:
    der = key.sign(canonical_json(receipt).encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return _base64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def verify_coordinator_lease(
    lease: dict[str, Any],
    key_id: str,
    public_jwk_value: dict[str, Any],
    signature_base64: str,
    trust_path: Path,
) -> None:
    if public_jwk_value.get("kty") != "EC" or public_jwk_value.get("crv") != "P-256":
        raise ValueError("Coordinator lease key is not P-256")
    x = _base64url_decode(str(public_jwk_value.get("x", "")))
    y = _base64url_decode(str(public_jwk_value.get("y", "")))
    if len(x) != 32 or len(y) != 32:
        raise ValueError("Coordinator lease key is malformed")
    trusted: dict[str, Any] = {}
    if trust_path.exists():
        trusted = json.loads(trust_path.read_text(encoding="utf-8"))
    existing = trusted.get(key_id)
    if existing is not None and canonical_json(existing) != canonical_json(public_jwk_value):
        raise RuntimeError("Coordinator key identity changed unexpectedly")
    raw_signature = _base64url_decode(signature_base64)
    if len(raw_signature) != 64:
        raise ValueError("Coordinator lease signature is malformed")
    r, s = int.from_bytes(raw_signature[:32], "big"), int.from_bytes(raw_signature[32:], "big")
    public_key = ec.EllipticCurvePublicNumbers(
        int.from_bytes(x, "big"), int.from_bytes(y, "big"), ec.SECP256R1(),
    ).public_key()
    try:
        public_key.verify(
            encode_dss_signature(r, s), canonical_json(lease).encode("utf-8"), ec.ECDSA(hashes.SHA256()),
        )
    except InvalidSignature as error:
        raise RuntimeError("Coordinator lease signature is invalid") from error
    if existing is None:
        # Trust-on-first-use is anchored by the authenticated HTTPS control-plane
        # connection. Production releases should ship a pinned coordinator root
        # and an explicit, signed key-rotation chain.
        trusted[key_id] = public_jwk_value
        trust_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_private(trust_path, json.dumps(trusted, sort_keys=True) + "\n")


def _base64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _base64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
