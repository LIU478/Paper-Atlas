#!/usr/bin/env python3
"""Offline translation adapter. Requires optional argostranslate package and zh/en language packages."""
import sys
try:
    import argostranslate.translate
except Exception as e:
    print('ARGOS_NOT_INSTALLED:'+str(e)); raise SystemExit(2)
text=sys.stdin.read().strip()
try:
    print(argostranslate.translate.translate(text, 'en', 'zh'))
except Exception as e:
    print('ARGOS_LANGUAGE_PACKAGE_MISSING:'+str(e)); raise SystemExit(3)
