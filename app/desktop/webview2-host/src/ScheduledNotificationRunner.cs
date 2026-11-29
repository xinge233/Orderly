using System;
using System.IO;
using System.Windows.Forms;

namespace Orderly.Desktop
{
    internal static class ScheduledNotificationRunner
    {
        public static int Run(string payloadPath)
        {
            string fullPath = Path.GetFullPath(payloadPath);
            ScheduledNotificationPayload payload;
            try
            {
                payload = ScheduledNotificationPayload.Read(fullPath);
            }
            catch (Exception)
            {
                return 2;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (TrayNotificationService notification = new TrayNotificationService())
            using (ApplicationContext context = new ApplicationContext())
            using (Timer timer = new Timer())
            {
                timer.Interval = 10000;
                timer.Tick += delegate
                {
                    timer.Stop();
                    context.ExitThread();
                };
                notification.Show(payload.Title, payload.BuildMessage());
                timer.Start();
                Application.Run(context);
            }
            return 0;
        }
    }
}

