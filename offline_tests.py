"""Deny network and external processes during offline unittest modules."""
import unittest
from unittest.mock import patch


def setUpModule():
    # Block below subprocess.run so fixtures can still mock curl responses.
    for target in ("subprocess.Popen", "socket.getaddrinfo", "socket.socket.connect",
                   "socket.socket.connect_ex", "socket.socket.sendto"):
        guard = patch(target, side_effect=AssertionError(f"Unexpected offline I/O via {target}"))
        guard.start()
        unittest.addModuleCleanup(guard.stop)
