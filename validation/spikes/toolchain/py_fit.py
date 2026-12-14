"""Python side of the #530 spike: the same quantities with numpy and arch.

Research-only. Run from a virtual environment installed from
requirements.lock with --require-hashes; never in the Worker or CI.
    python -I validation/spikes/toolchain/py_fit.py
"""
import json
import pathlib
import platform
import resource
import time

import numpy as np
from arch import arch_model

here = pathlib.Path(__file__).resolve().parent
fx = json.loads((here / "returns.json").read_text())
r = np.asarray(fx["returns"], dtype=float)

t0 = time.perf_counter()
# Scale by 100 for the optimiser, as arch recommends; convert back below.
res = arch_model(r * 100, mean="Zero", vol="GARCH", p=1, q=1, dist="normal", rescale=False).fit(disp="off")
ms = (time.perf_counter() - t0) * 1000
p = res.params
f = res.forecast(horizon=1, reindex=False).variance.values[-1, 0]
losses = np.sort(-r)
k = int(np.ceil(0.99 * len(losses))) - 1
print(json.dumps({
    "toolchain": f"python {platform.python_version()} numpy {np.__version__} arch {__import__('arch').__version__}",
    "hand_sample_sd": float(np.std(fx["hand"]["returns"], ddof=1)),
    "sample_sd": float(np.std(r, ddof=1)),
    "hist_var99": float(losses[k]),
    "garch": {
        "omega": float(p["omega"]) / 1e4, "alpha": float(p["alpha[1]"]), "beta": float(p["beta[1]"]),
        "persistence": float(p["alpha[1]"] + p["beta[1]"]), "sigma_next": float(np.sqrt(f)) / 100,
        "neg_loglik_gauss": float(-res.loglikelihood) - len(r) * np.log(100),
        "converged": int(res.convergence_flag) == 0,
    },
    "fit_ms": round(ms, 1),
    "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
}, indent=2))
