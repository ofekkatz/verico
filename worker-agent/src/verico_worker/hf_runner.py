from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any


def main() -> None:
    parser = argparse.ArgumentParser(prog="verico-hf-runner")
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--metrics", type=Path, required=True)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    run(args.input, args.output, args.metrics, args.model, args.config)


def run(input_path: Path, output_path: Path, metrics_path: Path, model_path: Path, config_path: Path) -> None:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    expected = {"max_new_tokens", "seed", "dtype", "required_gpu", "gpu_index"}
    if not isinstance(config, dict) or set(config) != expected:
        raise ValueError("Execution configuration is malformed")
    rows = [json.loads(line) for line in input_path.read_text(encoding="utf-8").strip().splitlines()]
    if not rows or any(not isinstance(row, dict) or set(row) != {"id", "prompt"} or not isinstance(row["id"], str) or not isinstance(row["prompt"], str) for row in rows):
        raise ValueError("Input does not match the approved id/prompt JSONL schema")

    import torch  # type: ignore
    from transformers import AutoModelForCausalLM, AutoModelForSeq2SeqLM, AutoTokenizer  # type: ignore

    cuda = bool(torch.cuda.is_available())
    if config["required_gpu"] and not cuda:
        raise RuntimeError("This work unit requires a graphics card, but PyTorch cannot access one")
    device = f"cuda:{int(config['gpu_index'])}" if cuda else "cpu"
    if cuda:
        torch.cuda.set_device(int(config["gpu_index"]))
        torch.cuda.reset_peak_memory_stats()
    dtype = _dtype(torch, str(config["dtype"]), cuda)
    seed = int(config["seed"])
    torch.manual_seed(seed)
    if cuda:
        torch.cuda.manual_seed_all(seed)
    torch.use_deterministic_algorithms(True)

    tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True, trust_remote_code=False)
    tokenizer.padding_side = "left"
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    try:
        model = AutoModelForCausalLM.from_pretrained(model_path, local_files_only=True, trust_remote_code=False, torch_dtype=dtype)
    except ValueError:
        model = AutoModelForSeq2SeqLM.from_pretrained(model_path, local_files_only=True, trust_remote_code=False, torch_dtype=dtype)
    model.eval()
    model.to(device)
    prompts = [row["prompt"] for row in rows]
    encoded = tokenizer(prompts, return_tensors="pt", padding=True, truncation=True, max_length=4096)
    encoded = {key: value.to(device) for key, value in encoded.items()}
    with torch.inference_mode():
        generated = model.generate(
            **encoded,
            max_new_tokens=int(config["max_new_tokens"]),
            do_sample=False,
            num_beams=1,
            use_cache=True,
            pad_token_id=tokenizer.pad_token_id,
            eos_token_id=tokenizer.eos_token_id,
        )
    is_encoder_decoder = bool(getattr(model.config, "is_encoder_decoder", False))
    generated_only = generated if is_encoder_decoder else generated[:, encoded["input_ids"].shape[1]:]
    texts = tokenizer.batch_decode(generated_only, skip_special_tokens=True, clean_up_tokenization_spaces=False)
    output_rows = [{"id": row["id"], "text": text} for row, text in zip(rows, texts, strict=True)]
    output_path.write_text("\n".join(json.dumps(row, separators=(",", ":"), ensure_ascii=False) for row in output_rows) + "\n", encoding="utf-8")
    peak_vram = round(torch.cuda.max_memory_allocated() / 1_048_576) if cuda else 0
    metrics = {
        "input_tokens": int(encoded["attention_mask"].sum().item()),
        "output_tokens": int(sum(sequence.numel() for sequence in generated_only)),
        "peak_vram_mb": peak_vram,
    }
    metrics_path.write_text(json.dumps(metrics, sort_keys=True), encoding="utf-8")


def _dtype(torch: Any, policy: str, cuda: bool) -> Any:
    if policy == "FLOAT32" or not cuda:
        return torch.float32
    if policy == "BFLOAT16":
        if not torch.cuda.is_bf16_supported():
            raise RuntimeError("This graphics card does not support the requested BF16 policy")
        return torch.bfloat16
    if policy in {"AUTO", "FLOAT16"}:
        return torch.float16
    raise ValueError("Numerical policy is unsupported")


if __name__ == "__main__":
    main()
