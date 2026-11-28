using System;
using System.Drawing;
using System.Windows.Forms;

namespace Orderly.Desktop
{
    internal sealed class TrayNotificationService : IDisposable
    {
        private readonly NotifyIcon icon;
        private readonly Timer hideTimer;
        private bool disposed;

        public TrayNotificationService()
        {
            icon = new NotifyIcon();
            icon.Icon = SystemIcons.Information;
            icon.Text = "Orderly";
            icon.BalloonTipClicked += delegate { OnClicked(); };

            hideTimer = new Timer();
            hideTimer.Interval = 10000;
            hideTimer.Tick += delegate
            {
                hideTimer.Stop();
                icon.Visible = false;
            };
        }

        public event Action Clicked;

        public void Show(string title, string message)
        {
            if (disposed)
            {
                return;
            }
            string safeTitle = Limit(title, 63, "Orderly 提醒");
            string safeMessage = Limit(message, 255, "日程提醒已到点");
            icon.Visible = true;
            icon.ShowBalloonTip(8000, safeTitle, safeMessage, ToolTipIcon.Info);
            hideTimer.Stop();
            hideTimer.Start();
        }

        public void Dispose()
        {
            if (disposed)
            {
                return;
            }
            disposed = true;
            hideTimer.Stop();
            hideTimer.Dispose();
            icon.Visible = false;
            icon.Dispose();
        }

        private void OnClicked()
        {
            Action handler = Clicked;
            if (handler != null)
            {
                handler();
            }
        }

        private static string Limit(string value, int maxLength, string fallback)
        {
            string normalized = String.IsNullOrWhiteSpace(value) ? fallback : value.Trim();
            return normalized.Length <= maxLength
                ? normalized
                : normalized.Substring(0, maxLength);
        }
    }
}

