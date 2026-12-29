"""Download and verify unmodified CC BY-NC-SA model weights for personal-use builds."""
import sys
from pathlib import Path
root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root))
from mood_models import MODELS, verified_model

def main():
    target = root / "web" / "ai-models"
    for name in MODELS:
        path = verified_model(target, name)
        print(f"Verified {name}: {path.stat().st_size:,} bytes", flush=True)
    print("All seven models verified.", flush=True)

if __name__ == "__main__":
    main()
