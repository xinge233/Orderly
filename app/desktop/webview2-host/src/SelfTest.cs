using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;

namespace Orderly.Desktop
{
    internal static class SelfTest
    {
        public static int Run(string resultPath)
        {
            List<string> failures = new List<string>();
            string root = Path.Combine(
                Path.GetTempPath(),
                "orderly-webview2-self-test-" + Guid.NewGuid().ToString("N")
            );
            try
            {
                Directory.CreateDirectory(root);
                LaunchOptions options = LaunchOptions.Parse(
                    new string[]
                    {
                        "--url",
                        "http://127.0.0.1:18080/",
                        "--data-root",
                        root,
                        "--mode",
                        "test"
                    }
                );
                Check(failures, options.Url.Port == 18080, "valid local URL port");
                Check(
                    failures,
                    NavigationPolicy.Allows(
                        new Uri("http://127.0.0.1:18080/assets/app.js"),
                        options.Url
                    ),
                    "same origin navigation"
                );
                Check(
                    failures,
                    !NavigationPolicy.Allows(
                        new Uri("http://127.0.0.1:18081/"),
                        options.Url
                    ),
                    "different port rejected"
                );
                Check(
                    failures,
                    !NavigationPolicy.Allows(
                        new Uri("https://example.com/"),
                        options.Url
                    ),
                    "external origin rejected"
                );
                Check(
                    failures,
                    NavigationPolicy.AllowsPreview(
                        new Uri("http://127.0.0.1:18081/"),
                        options.Url
                    ),
                    "loopback preview origin accepted in a separate window"
                );
                Check(
                    failures,
                    !NavigationPolicy.AllowsPreview(
                        new Uri("http://localhost:18081/"),
                        options.Url
                    ),
                    "preview host must be literal loopback"
                );
                Check(
                    failures,
                    !NavigationPolicy.AllowsPreview(
                        new Uri("http://127.0.0.1:18081/path"),
                        options.Url
                    ),
                    "preview path restricted to application root"
                );
                Check(failures, NavigationPolicy.IsMainDocument(options.Url, options.Url),
                    "desktop exit accepts main document");
                Check(failures, !NavigationPolicy.IsMainDocument(
                    new Uri("http://127.0.0.1:18080/module/frame"), options.Url),
                    "desktop exit refuses module document");
                Check(failures, !NavigationPolicy.IsMainDocument(
                    new Uri("http://127.0.0.1:18081/"), options.Url),
                    "desktop exit refuses preview origin");
                Reject(failures, "https://127.0.0.1:18080/");
                Reject(failures, "http://localhost:18080/");
                Reject(failures, "file:///C:/Windows/win.ini");
                Reject(failures, "http://127.0.0.1:18080/?path=C:/Windows");
                Check(
                    failures,
                    HostActivation.BuildSuffix(root)
                        == HostActivation.BuildSuffix(root.ToUpperInvariant()),
                    "activation identity is path-case stable"
                );
                Check(
                    failures,
                    !String.IsNullOrWhiteSpace(AppIdentity.ApplicationUserModelId),
                    "application user model id is declared"
                );
                Check(
                    failures,
                    WindowVisibilityPolicy.IsWithinWorkArea(
                        new Rectangle(100, 100, 500, 400),
                        new Rectangle(0, 0, 1920, 1080)
                    ),
                    "window fully inside work area"
                );
                Check(
                    failures,
                    !WindowVisibilityPolicy.IsWithinWorkArea(
                        new Rectangle(1500, 100, 500, 400),
                        new Rectangle(0, 0, 1920, 1080)
                    ),
                    "window outside work area detected"
                );

                ScheduledNotificationPayload payload = new ScheduledNotificationPayload();
                payload.ModuleId = "module_calendar";
                payload.ReminderId = "event:test";
                payload.Title = "Self test reminder";
                payload.RemindAt = "2030-01-01T10:00:00+08:00";
                string payloadPath = Path.Combine(root, "reminder.json");
                ScheduledNotificationPayload.Write(payloadPath, payload);
                ScheduledNotificationPayload restored =
                    ScheduledNotificationPayload.Read(payloadPath);
                Check(failures, restored.Title == payload.Title, "scheduled payload round trip");
                Check(
                    failures,
                    restored.BuildMessage().Contains("10:00:00"),
                    "scheduled payload preserves second precision"
                );

                string taskPath = Path.Combine(root, "reminder.task.xml");
                WindowsScheduledNotificationService.WriteTaskXml(
                    taskPath,
                    "OrderlyWebView2Host.exe",
                    "--notify-reminder \"reminder.json\"",
                    new DateTimeOffset(2030, 1, 1, 10, 0, 0, TimeSpan.FromHours(8))
                );
                string taskXml = File.ReadAllText(taskPath, Encoding.Unicode);
                Check(failures, taskXml.Contains("<Command>OrderlyWebView2Host.exe</Command>"), "task command serialized");
                Check(failures, taskXml.Contains("2030-01-01T10:00:00"), "task start boundary serialized");
            }
            catch (Exception exception)
            {
                failures.Add("unexpected exception: " + exception);
            }
            finally
            {
                try
                {
                    if (Directory.Exists(root))
                    {
                        Directory.Delete(root, true);
                    }
                }
                catch
                {
                }
            }

            StringBuilder result = new StringBuilder();
            if (failures.Count == 0)
            {
                result.AppendLine("PASS");
                result.AppendLine("WebView2 host option and navigation checks passed.");
            }
            else
            {
                result.AppendLine("FAIL");
                foreach (string failure in failures)
                {
                    result.AppendLine(failure);
                }
            }

            string fullResultPath = Path.GetFullPath(resultPath);
            Directory.CreateDirectory(Path.GetDirectoryName(fullResultPath));
            File.WriteAllText(fullResultPath, result.ToString(), new UTF8Encoding(false));
            return failures.Count == 0 ? 0 : 1;
        }

        private static void Reject(List<string> failures, string url)
        {
            try
            {
                LaunchOptions.ParseLocalUrl(url);
                failures.Add("URL should be rejected: " + url);
            }
            catch (ArgumentException)
            {
            }
        }

        private static void Check(List<string> failures, bool condition, string description)
        {
            if (!condition)
            {
                failures.Add("failed: " + description);
            }
        }
    }
}
