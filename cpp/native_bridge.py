from __future__ import annotations

import ctypes
from pathlib import Path
import threading
from typing import Sequence

import numpy as np

DEFAULT_DLL_PATH = Path(__file__).resolve().parent / "build" / "meiiie_engine.dll"


class NativeMeiiieRunner:

    def __init__(self, mbin_path: Path, *, dll_path: Path = DEFAULT_DLL_PATH, num_threads: int = 8) -> None:
        self.mbin_path = Path(mbin_path).resolve()
        self.dll_path = Path(dll_path).resolve()
        if not self.dll_path.exists():
            raise FileNotFoundError(f"Missing native DLL: {self.dll_path}")
        if not self.mbin_path.exists():
            raise FileNotFoundError(f"Missing mbin weights: {self.mbin_path}")

        lib = ctypes.CDLL(str(self.dll_path))
        lib.meiiie_load_file.argtypes = [ctypes.c_char_p, ctypes.c_int]
        lib.meiiie_load_file.restype = ctypes.c_void_p
        lib.meiiie_last_error.restype = ctypes.c_char_p
        lib.meiiie_destroy.argtypes = [ctypes.c_void_p]
        lib.meiiie_set_threads.argtypes = [ctypes.c_void_p, ctypes.c_int]
        lib.meiiie_vocab_size.argtypes = [ctypes.c_void_p]
        lib.meiiie_vocab_size.restype = ctypes.c_int
        lib.meiiie_max_seq_len.argtypes = [ctypes.c_void_p]
        lib.meiiie_max_seq_len.restype = ctypes.c_int
        lib.meiiie_state_create.argtypes = [ctypes.c_void_p, ctypes.c_int]
        lib.meiiie_state_create.restype = ctypes.c_void_p
        lib.meiiie_state_reset.argtypes = [ctypes.c_void_p]
        lib.meiiie_state_destroy.argtypes = [ctypes.c_void_p]
        lib.meiiie_forward_token.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_float),
            ctypes.c_int,
        ]
        lib.meiiie_forward_token_pair.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_float),
            ctypes.POINTER(ctypes.c_float),
            ctypes.c_int,
        ]
        self._lib = lib
        self._handle = lib.meiiie_load_file(str(self.mbin_path).encode("utf-8"), int(num_threads))
        if not self._handle:
            err = lib.meiiie_last_error()
            msg = err.decode("utf-8", errors="replace") if err else "unknown load error"
            raise RuntimeError(f"Failed to load native mbin: {msg}")
        self.vocab_size = int(lib.meiiie_vocab_size(self._handle))
        self.max_seq_len = int(lib.meiiie_max_seq_len(self._handle))
        self._st0 = lib.meiiie_state_create(self._handle, self.max_seq_len)
        self._st1 = lib.meiiie_state_create(self._handle, self.max_seq_len)
        self._lg0 = np.zeros(self.vocab_size, dtype=np.float32)
        self._lg1 = np.zeros(self.vocab_size, dtype=np.float32)
        self._p0 = self._lg0.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
        self._p1 = self._lg1.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
        self._lock = threading.Lock()

    def close(self) -> None:
        if getattr(self, "_st0", None):
            self._lib.meiiie_state_destroy(self._st0)
            self._st0 = None
        if getattr(self, "_st1", None):
            self._lib.meiiie_state_destroy(self._st1)
            self._st1 = None
        if getattr(self, "_handle", None):
            self._lib.meiiie_destroy(self._handle)
            self._handle = None

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def prefill_single(self, token_ids: Sequence[int]) -> np.ndarray:
        self._lib.meiiie_state_reset(self._st0)
        n = len(token_ids)
        for i in range(n - 1):
            self._lib.meiiie_forward_token(self._handle, self._st0, int(token_ids[i]), None, 0)
        self._lib.meiiie_forward_token(self._handle, self._st0, int(token_ids[-1]), self._p0, 1)
        return self._lg0

    def step_single(self, token_id: int) -> np.ndarray:
        self._lib.meiiie_forward_token(self._handle, self._st0, int(token_id), self._p0, 1)
        return self._lg0

    def prefill_pair(self, ids0: Sequence[int], ids1: Sequence[int]) -> tuple[np.ndarray, np.ndarray]:
        self._lib.meiiie_state_reset(self._st0)
        self._lib.meiiie_state_reset(self._st1)
        n0 = len(ids0) - 1
        n1 = len(ids1) - 1
        common = min(n0, n1)
        for i in range(common):
            self._lib.meiiie_forward_token_pair(
                self._handle, self._st0, int(ids0[i]), self._st1, int(ids1[i]), None, None, 0
            )
        for i in range(common, n0):
            self._lib.meiiie_forward_token(self._handle, self._st0, int(ids0[i]), None, 0)
        for i in range(common, n1):
            self._lib.meiiie_forward_token(self._handle, self._st1, int(ids1[i]), None, 0)
        self._lib.meiiie_forward_token_pair(
            self._handle, self._st0, int(ids0[-1]), self._st1, int(ids1[-1]), self._p0, self._p1, 1
        )
        return self._lg0, self._lg1

    def step_pair(self, tok0: int, tok1: int) -> tuple[np.ndarray, np.ndarray]:
        self._lib.meiiie_forward_token_pair(
            self._handle, self._st0, int(tok0), self._st1, int(tok1), self._p0, self._p1, 1
        )
        return self._lg0, self._lg1
