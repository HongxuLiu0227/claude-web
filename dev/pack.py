"""打 Mac/Windows 都能用的发布包。

Windows 的 zip 工具不写 POSIX 权限位，解压到 macOS 后 start.sh / start.command
会丢掉可执行权限。这里用 Python 的 ZipInfo.external_attr 显式写入 0755，
这样在 Mac 上解压完就能直接双击 .command。

用法： python dev/pack.py [输出路径]
"""
import os
import stat
import sys
import time
import zipfile

SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.basename(SRC)
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(SRC), ROOT + '-mac.zip')

EXEC_EXTS = {'.sh', '.command', '.py'}
SKIP_DIRS = {'.git', 'node_modules', '__pycache__', 'chrome-profile'}
SKIP_FILES = {'.DS_Store', 'Thumbs.db'}


def main():
    count = 0
    with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for dirpath, dirnames, filenames in os.walk(SRC):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for fn in sorted(filenames):
                if fn in SKIP_FILES or fn.startswith('ui') and fn.endswith('.png'):
                    continue
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, SRC).replace('\\', '/')
                st = os.stat(full)

                zi = zipfile.ZipInfo(f'{ROOT}/{rel}', date_time=time.localtime(st.st_mtime)[:6])
                mode = 0o755 if os.path.splitext(fn)[1].lower() in EXEC_EXTS else 0o644
                zi.external_attr = (stat.S_IFREG | mode) << 16
                zi.compress_type = zipfile.ZIP_DEFLATED
                with open(full, 'rb') as f:
                    z.writestr(zi, f.read())
                count += 1

    size = os.path.getsize(OUT)
    print(f'打包完成：{count} 个文件，{size / 1024:.1f} KB')
    print(f'输出：{OUT}')


if __name__ == '__main__':
    main()
