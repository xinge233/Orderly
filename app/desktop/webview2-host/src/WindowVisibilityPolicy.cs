using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Orderly.Desktop
{
    internal static class WindowVisibilityPolicy
    {
        private const uint GA_ROOTOWNER = 3;
        private const int DWMWA_CLOAKED = 14;

        [StructLayout(LayoutKind.Sequential)]
        private struct NativePoint
        {
            public int X;
            public int Y;

            public NativePoint(int x, int y)
            {
                X = x;
                Y = y;
            }
        }

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(NativePoint point);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr window, uint flags);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(
            IntPtr window,
            int attribute,
            out int value,
            int valueSize
        );

        internal static bool IsWithinWorkArea(Rectangle bounds, Rectangle workArea)
        {
            return workArea.Contains(bounds);
        }

        /**
         * 仅在窗口无法完整展示时要求系统通知。最大化或普通窗口完整可见时，
         * 保留给后续自定义弹窗；被其他窗口遮挡、移出工作区、隐藏或最小化时返回 true。
         */
        public static bool RequiresSystemNotification(Form form)
        {
            if (form == null || form.IsDisposed || !form.Visible
                || form.WindowState == FormWindowState.Minimized
                || !form.IsHandleCreated)
            {
                return true;
            }
            try
            {
                int cloaked = 0;
                if (DwmGetWindowAttribute(
                        form.Handle,
                        DWMWA_CLOAKED,
                        out cloaked,
                        Marshal.SizeOf(typeof(int))
                    ) == 0 && cloaked != 0)
                {
                    return true;
                }

                Rectangle bounds = form.Bounds;
                Rectangle workArea = Screen.FromHandle(form.Handle).WorkingArea;
                if (!IsWithinWorkArea(bounds, workArea))
                {
                    return true;
                }

                int[] fractions = new int[] { 10, 50, 90 };
                foreach (int vertical in fractions)
                {
                    foreach (int horizontal in fractions)
                    {
                        Point point = new Point(
                            bounds.Left + (bounds.Width * horizontal / 100),
                            bounds.Top + (bounds.Height * vertical / 100)
                        );
                        IntPtr hit = WindowFromPoint(new NativePoint(point.X, point.Y));
                        if (hit == IntPtr.Zero)
                        {
                            return true;
                        }
                        IntPtr owner = GetAncestor(hit, GA_ROOTOWNER);
                        if (owner != form.Handle)
                        {
                            return true;
                        }
                    }
                }
                return false;
            }
            catch (Exception)
            {
                return true;
            }
        }
    }
}

