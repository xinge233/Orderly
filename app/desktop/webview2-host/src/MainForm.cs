using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Orderly.Desktop
{
    internal sealed class MainForm : Form
    {
        private readonly LaunchOptions options;
        private readonly HostActivation activation;
        private readonly WebView2 webView;
        private readonly Timer healthTimer;
        private readonly Timer reminderTimer;
        private readonly TrayNotificationService systemNotifications;
        private readonly ReminderApiClient reminderClient = new ReminderApiClient();
        private bool allowClose;
        private bool reminderPollInFlight;
        private long lastReminderSequence;
        private bool everHealthy;
        private bool closingRequested;
        private bool schedulingStarted;
        private int healthFailures;

        public MainForm(LaunchOptions options, HostActivation activation)
        {
            this.options = options;
            this.activation = activation;
            Text = "\u5F52\u5E8F Orderly";
            MinimumSize = new Size(960, 640);
            BackColor = Color.White;
            WindowStateStore.Apply(this, WindowStateStore.Load(options.DataRoot));

            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            webView.AllowExternalDrop = true;
            webView.DefaultBackgroundColor = Color.White;
            Controls.Add(webView);

            healthTimer = new Timer();
            healthTimer.Interval = 2000;
            healthTimer.Tick += HealthTimerTick;

            reminderTimer = new Timer();
            reminderTimer.Interval = 1000;
            reminderTimer.Tick += ReminderTimerTick;

            systemNotifications = new TrayNotificationService();
            systemNotifications.Clicked += RestoreFromNotification;

            Shown += MainFormShown;
            FormClosing += MainFormClosing;
            FormClosed += MainFormClosed;
            activation.Activated += ActivateFromSecondInstance;
        }

        private async void MainFormShown(object sender, EventArgs e)
        {
            try
            {
                WindowsScheduledNotificationService.CleanupStale(options.DataRoot);
                await InitializeWebViewAsync();
                if (closingRequested || allowClose || IsDisposed || Disposing) return;
                healthTimer.Start();
                reminderTimer.Start();
            }
            catch (Exception exception)
            {
                if (closingRequested || allowClose || IsDisposed || Disposing) return;
                DiagnosticLog.Write(options.DataRoot, "WebView2 initialization failed: " + exception);
                MessageBox.Show(
                    this,
                    "WebView2 could not start.\r\n\r\n" + exception.Message,
                    "Orderly",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                allowClose = true;
                Close();
            }
        }

        private async Task InitializeWebViewAsync()
        {
            CoreWebView2CreationProperties creation = new CoreWebView2CreationProperties();
            creation.UserDataFolder = Path.Combine(options.DataRoot, "webview2");
            if (!String.IsNullOrWhiteSpace(options.RuntimeFolder))
            {
                string executable = Path.Combine(
                    options.RuntimeFolder,
                    "msedgewebview2.exe"
                );
                if (!File.Exists(executable))
                {
                    throw new InvalidOperationException(
                        "The configured WebView2 Runtime folder is invalid: "
                        + options.RuntimeFolder
                    );
                }
                creation.BrowserExecutableFolder = options.RuntimeFolder;
            }
            else
            {
                CoreWebView2Environment.GetAvailableBrowserVersionString();
            }

            webView.CreationProperties = creation;
            await webView.EnsureCoreWebView2Async();

            CoreWebView2 core = webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;

            // Only an explicit exit signal is supported. No commands, URLs or arguments.
            core.WebMessageReceived += DesktopExitRequested;
            await core.AddScriptToExecuteOnDocumentCreatedAsync(
                "(function(){if(window!==window.top || location.origin!=='"
                + options.Url.GetLeftPart(UriPartial.Authority)
                + "' || !['/','/index.html'].includes(location.pathname))return;"
                + "Object.defineProperty(window,'orderlyRequestDesktopExit',{value:()=>"
                + "window.chrome.webview.postMessage('orderly:desktop-exit:v1')});})();"
            );
            core.NavigationStarting += NavigationStarting;
            core.NewWindowRequested += NewWindowRequested;
            core.PermissionRequested += PermissionRequested;
            core.DownloadStarting += DownloadStarting;
            core.ProcessFailed += ProcessFailed;
            core.Navigate(options.Url.AbsoluteUri);
            everHealthy = true;
        }

        private void DesktopExitRequested(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            Uri source;
            Uri current;
            if (!closingRequested && !allowClose
                && e.WebMessageAsJson == "\"orderly:desktop-exit:v1\""
                && Uri.TryCreate(e.Source, UriKind.Absolute, out source)
                && Uri.TryCreate(webView.CoreWebView2.Source, UriKind.Absolute, out current)
                && NavigationPolicy.IsMainDocument(source, options.Url)
                && NavigationPolicy.IsMainDocument(current, options.Url))
            {
                BeginInvoke(new Action(Close));
            }
        }

        private void NavigationStarting(
            object sender,
            CoreWebView2NavigationStartingEventArgs e
        )
        {
            Uri target;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out target)
                || !NavigationPolicy.Allows(target, options.Url))
            {
                e.Cancel = true;
                if (e.IsUserInitiated)
                {
                    OpenExternal(target);
                }
            }
        }

        private void NewWindowRequested(
            object sender,
            CoreWebView2NewWindowRequestedEventArgs e
        )
        {
            e.Handled = true;
            Uri target;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out target))
            {
                return;
            }
            if (NavigationPolicy.Allows(target, options.Url))
            {
                webView.CoreWebView2.Navigate(target.AbsoluteUri);
            }
            else if (e.IsUserInitiated
                && NavigationPolicy.AllowsPreview(target, options.Url))
            {
                PreviewWindow preview = new PreviewWindow(options, target);
                preview.Show(this);
            }
            else if (e.IsUserInitiated)
            {
                OpenExternal(target);
            }
        }

        private static void PermissionRequested(
            object sender,
            CoreWebView2PermissionRequestedEventArgs e
        )
        {
            e.State = CoreWebView2PermissionState.Deny;
        }

        private static void DownloadStarting(
            object sender,
            CoreWebView2DownloadStartingEventArgs e
        )
        {
            e.Cancel = true;
            e.Handled = true;
        }

        private void ProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            DiagnosticLog.Write(
                options.DataRoot,
                "WebView2 process failed: " + e.ProcessFailedKind
            );
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                allowClose = true;
                BeginInvoke(new Action(Close));
            }
        }

        private void MainFormClosing(object sender, FormClosingEventArgs e)
        {
            if (allowClose)
            {
                return;
            }
            e.Cancel = true;
            if (closingRequested)
            {
                return;
            }

            closingRequested = true;
            healthTimer.Stop();
            reminderTimer.Stop();
            BeginInvoke(new Action(FinishClose));
        }

        private async void FinishClose()
        {
            try
            {
                await FinishCloseAsync();
            }
            catch (Exception exception)
            {
                DiagnosticLog.Write(options.DataRoot, "Shutdown failed: " + exception);
                CancelClose("归序未能安全退出。请稍后重试。");
            }
        }

        private async Task FinishCloseAsync()
        {
            ShutdownRequestResult readiness = await ShutdownClient.CheckReadinessAsync(options.Url);
            // A refused loopback connection means there is no HTTP listener to shut down.
            // Do not strand the shell; timeouts and explicit 409 responses do NOT take this path.
            if (readiness == ShutdownRequestResult.NoListener)
            {
                allowClose = true;
                Close();
                return;
            }
            if (readiness != ShutdownRequestResult.Accepted)
            {
                CancelClose(ShutdownClient.UserMessage(readiness));
                return;
            }
            Hide();
            WindowsScheduledNotificationService scheduledNotifications =
                new WindowsScheduledNotificationService();
            try
            {
                schedulingStarted = true;
                ScheduleResult schedule = await scheduledNotifications.SchedulePendingAsync(
                    options.Url,
                    options.DataRoot,
                    Application.ExecutablePath
                );
                if (schedule.TotalCount > schedule.ScheduledCount)
                {
                    ShowForCloseDialog();
                    MessageBox.Show(
                        this,
                        "Reminder count exceeds the current 30-day/100-item close schedule limit. "
                        + "Only " + schedule.ScheduledCount.ToString() + " of "
                        + schedule.TotalCount.ToString() + " future reminders were registered.",
                        "Orderly",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    Hide();
                }
            }
            catch (Exception exception)
            {
                DiagnosticLog.Write(
                    options.DataRoot,
                    "Scheduled reminder registration failed: " + exception
                );
                ShowForCloseDialog();
                DialogResult cancelClose = MessageBox.Show(
                    this,
                    "Orderly could not register reminders for the closed state.\r\n\r\n"
                    + exception.Message
                    + "\r\n\r\nCancel closing? Choose Yes to cancel closing; No to close anyway.",
                    "Orderly",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button1
                );
                if (cancelClose == DialogResult.Yes)
                {
                    CancelClose(null);
                    return;
                }
                Hide();
            }

            ShutdownRequestResult result = await ShutdownClient.RequestAsync(options.Url);
            if (result == ShutdownRequestResult.Accepted || result == ShutdownRequestResult.NoListener)
            {
                allowClose = true;
                Close();
                return;
            }

            CancelClose(ShutdownClient.UserMessage(result));
        }

        private void CancelClose(string message)
        {
            if (IsDisposed || Disposing) return;
            ShowForCloseDialog();
            try
            {
                if (schedulingStarted) WindowsScheduledNotificationService.CleanupStale(options.DataRoot);
            }
            catch (Exception exception)
            {
                DiagnosticLog.Write(options.DataRoot, "Reminder cleanup failed: " + exception);
            }
            try
            {
                if (!String.IsNullOrEmpty(message))
                    MessageBox.Show(this, message, "归序", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                healthFailures = 0;
                schedulingStarted = false;
                closingRequested = false;
                healthTimer.Start();
                reminderTimer.Start();
            }
        }

        private void ShowForCloseDialog()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Show();
            Activate();
        }

        private async void HealthTimerTick(object sender, EventArgs e)
        {
            bool alive = await ShutdownClient.IsAliveAsync(options.Url);
            if (closingRequested || allowClose || IsDisposed || Disposing) return;
            if (alive)
            {
                everHealthy = true;
                healthFailures = 0;
                return;
            }
            if (!everHealthy)
            {
                return;
            }
            healthFailures++;
            if (healthFailures >= 3)
            {
                healthTimer.Stop();
                allowClose = true;
                Close();
            }
        }

        private async void ReminderTimerTick(object sender, EventArgs e)
        {
            if (reminderPollInFlight || IsDisposed || !IsHandleCreated)
            {
                return;
            }
            reminderPollInFlight = true;
            try
            {
                List<ReminderNotification> items = await reminderClient.GetNotificationsAsync(
                    options.Url,
                    lastReminderSequence
                );
                foreach (ReminderNotification item in items)
                {
                    string status;
                    try
                    {
                        if (WindowVisibilityPolicy.RequiresSystemNotification(this))
                        {
                            systemNotifications.Show(item.Title, BuildRuntimeMessage(item.RemindAt));
                            DiagnosticLog.Write(
                                options.DataRoot,
                                "Reminder presented as system notification: " + item.ReminderId
                            );
                            status = "PRESENTED";
                        }
                        else
                        {
                            DiagnosticLog.Write(
                                options.DataRoot,
                                "Reminder suppressed for future custom popup: " + item.ReminderId
                            );
                            status = "SUPPRESSED";
                        }
                    }
                    catch (Exception exception)
                    {
                        status = "FAILED";
                        DiagnosticLog.Write(
                            options.DataRoot,
                            "Reminder presentation failed: " + item.ReminderId + " " + exception.Message
                        );
                    }
                    try
                    {
                        await reminderClient.AcknowledgeAsync(options.Url, item.Sequence, status);
                    }
                    catch (Exception acknowledgeFailure)
                    {
                        DiagnosticLog.Write(
                            options.DataRoot,
                            "Reminder acknowledgement failed: " + acknowledgeFailure.Message
                        );
                    }
                    lastReminderSequence = Math.Max(lastReminderSequence, item.Sequence);
                }
            }
            catch (HttpRequestException)
            {
            }
            catch (TaskCanceledException)
            {
            }
            catch (Exception exception)
            {
                DiagnosticLog.Write(options.DataRoot, "Reminder polling failed: " + exception.Message);
            }
            finally
            {
                reminderPollInFlight = false;
            }
        }

        private void RestoreFromNotification()
        {
            if (IsDisposed || !IsHandleCreated)
            {
                return;
            }
            BeginInvoke(new Action(RestoreWindow));
        }

        private static string BuildRuntimeMessage(string remindAt)
        {
            DateTimeOffset parsed = DateTimeOffset.MinValue;
            if (DateTimeOffset.TryParse(
                remindAt,
                CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind,
                out parsed
            ))
            {
                return "日程提醒 · " + parsed.ToLocalTime().ToString(
                    "yyyy-MM-dd HH:mm:ss",
                    CultureInfo.CurrentCulture
                );
            }
            return "日程提醒已到点";
        }

        private void MainFormClosed(object sender, FormClosedEventArgs e)
        {
            healthTimer.Stop();
            healthTimer.Dispose();
            reminderTimer.Stop();
            reminderTimer.Dispose();
            systemNotifications.Dispose();
            WindowStateStore.Save(options.DataRoot, this);
            activation.Activated -= ActivateFromSecondInstance;
        }

        private void ActivateFromSecondInstance()
        {
            if (IsDisposed || !IsHandleCreated)
            {
                return;
            }
            BeginInvoke(new Action(RestoreWindow));
        }

        private void RestoreWindow()
        {
            if (closingRequested || allowClose || IsDisposed || Disposing) return;
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            Show();
            Activate();
            BringToFront();
        }

        private void OpenExternal(Uri target)
        {
            if (!NavigationPolicy.IsHttpExternal(target, options.Url))
            {
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo(target.AbsoluteUri)
                {
                    UseShellExecute = true
                });
            }
            catch (Win32Exception exception)
            {
                DiagnosticLog.Write(
                    options.DataRoot,
                    "Unable to open external link: " + exception.Message
                );
            }
        }
    }
}
