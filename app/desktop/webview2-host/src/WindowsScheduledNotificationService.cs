using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using System.Xml;

namespace Orderly.Desktop
{
    internal sealed class WindowsScheduledNotificationService
    {
        private const string TaskPrefix = "OrderlyReminder-";
        private const string TaskNamespace = "http://schemas.microsoft.com/windows/2004/02/mit/task";
        private readonly ReminderApiClient client = new ReminderApiClient();

        public async Task<ScheduleResult> SchedulePendingAsync(
            Uri baseUri,
            string dataRoot,
            string executablePath
        )
        {
            PendingReminderBatch batch = await client.GetPendingAsync(baseUri);
            string directory = ScheduleDirectory(dataRoot);
            CleanupStale(dataRoot);
            Directory.CreateDirectory(directory);
            List<string> createdTasks = new List<string>();
            try
            {
                foreach (PendingReminder reminder in batch.Items)
                {
                    DateTimeOffset remindAt = DateTimeOffset.MinValue;
                    if (!DateTimeOffset.TryParse(
                        reminder.RemindAt,
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.RoundtripKind,
                        out remindAt
                    ))
                    {
                        throw new InvalidDataException("提醒时间无效：" + reminder.ReminderId);
                    }
                    if (remindAt <= DateTimeOffset.Now.AddSeconds(2))
                    {
                        continue;
                    }
                    string taskId = ComputeTaskId(reminder);
                    string taskName = TaskPrefix + taskId;
                    string jsonPath = Path.Combine(directory, taskId + ".json");
                    string xmlPath = Path.Combine(directory, taskId + ".task.xml");
                    ScheduledNotificationPayload payload = new ScheduledNotificationPayload();
                    payload.ModuleId = reminder.ModuleId;
                    payload.ReminderId = reminder.ReminderId;
                    payload.Title = reminder.Title;
                    payload.RemindAt = reminder.RemindAt;
                    ScheduledNotificationPayload.Write(jsonPath, payload);
                    WriteTaskXml(
                        xmlPath,
                        executablePath,
                        "--notify-reminder \"" + jsonPath + "\"",
                        remindAt
                    );
                    int exitCode = RunSchtasks(
                        "/Create /XML \"" + xmlPath + "\" /TN \"" + taskName + "\" /F"
                    );
                    if (exitCode != 0)
                    {
                        throw new InvalidOperationException(
                            "Windows 计划通知注册失败，退出码 " + exitCode.ToString()
                        );
                    }
                    createdTasks.Add(taskName);
                    TryDelete(xmlPath);
                }
                return new ScheduleResult(createdTasks.Count, batch.TotalCount);
            }
            catch
            {
                foreach (string taskName in createdTasks)
                {
                    DeleteTask(taskName);
                }
                CleanupStale(dataRoot);
                throw;
            }
        }

        public static void CleanupStale(string dataRoot)
        {
            string directory = ScheduleDirectory(dataRoot);
            if (!Directory.Exists(directory))
            {
                return;
            }
            foreach (string jsonPath in Directory.GetFiles(directory, "*.json"))
            {
                string taskId = Path.GetFileNameWithoutExtension(jsonPath);
                DeleteTask(TaskPrefix + taskId);
                TryDelete(jsonPath);
                TryDelete(Path.Combine(directory, taskId + ".task.xml"));
            }
            foreach (string xmlPath in Directory.GetFiles(directory, "*.task.xml"))
            {
                TryDelete(xmlPath);
            }
        }

        internal static string ScheduleDirectory(string dataRoot)
        {
            return Path.Combine(Path.GetFullPath(dataRoot), "state", "scheduled-reminders");
        }

        internal static void WriteTaskXml(
            string path,
            string command,
            string arguments,
            DateTimeOffset startAt
        )
        {
            XmlWriterSettings settings = new XmlWriterSettings();
            settings.Encoding = new UnicodeEncoding(false, true);
            settings.Indent = false;
            settings.OmitXmlDeclaration = false;
            using (XmlWriter writer = XmlWriter.Create(path, settings))
            {
                writer.WriteStartDocument();
                writer.WriteStartElement("Task", TaskNamespace);
                writer.WriteAttributeString("version", "1.2");

                writer.WriteStartElement("RegistrationInfo");
                writer.WriteElementString("Description", "Orderly scheduled reminder");
                writer.WriteEndElement();

                writer.WriteStartElement("Triggers");
                writer.WriteStartElement("TimeTrigger");
                writer.WriteElementString(
                    "StartBoundary",
                    startAt.ToLocalTime().ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture)
                );
                writer.WriteElementString("Enabled", "true");
                writer.WriteEndElement();
                writer.WriteEndElement();

                writer.WriteStartElement("Principals");
                writer.WriteStartElement("Principal");
                writer.WriteAttributeString("id", "Author");
                writer.WriteElementString("UserId", WindowsIdentity.GetCurrent().Name);
                writer.WriteElementString("LogonType", "InteractiveToken");
                writer.WriteElementString("RunLevel", "LeastPrivilege");
                writer.WriteEndElement();
                writer.WriteEndElement();

                writer.WriteStartElement("Settings");
                writer.WriteElementString("MultipleInstancesPolicy", "IgnoreNew");
                writer.WriteElementString("DisallowStartIfOnBatteries", "false");
                writer.WriteElementString("StopIfGoingOnBatteries", "false");
                writer.WriteElementString("StartWhenAvailable", "true");
                writer.WriteElementString("RunOnlyIfIdle", "false");
                writer.WriteElementString("WakeToRun", "false");
                writer.WriteElementString("ExecutionTimeLimit", "PT2M");
                writer.WriteElementString("Enabled", "true");
                writer.WriteElementString("Hidden", "true");
                writer.WriteEndElement();

                writer.WriteStartElement("Actions");
                writer.WriteAttributeString("Context", "Author");
                writer.WriteStartElement("Exec");
                writer.WriteElementString("Command", command);
                writer.WriteElementString("Arguments", arguments);
                writer.WriteEndElement();
                writer.WriteEndElement();

                writer.WriteEndElement();
                writer.WriteEndDocument();
            }
        }

        private static string ComputeTaskId(PendingReminder reminder)
        {
            string source = (reminder.ModuleId ?? String.Empty)
                + "\n" + (reminder.ReminderId ?? String.Empty)
                + "\n" + (reminder.RemindAt ?? String.Empty);
            using (SHA256 sha256 = SHA256.Create())
            {
                byte[] hash = sha256.ComputeHash(Encoding.UTF8.GetBytes(source));
                StringBuilder builder = new StringBuilder(24);
                for (int index = 0; index < 12; index++)
                {
                    builder.Append(hash[index].ToString("x2"));
                }
                return builder.ToString();
            }
        }

        private static int RunSchtasks(string arguments)
        {
            string executable = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                "schtasks.exe"
            );
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = executable;
            info.Arguments = arguments;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            using (Process process = Process.Start(info))
            {
                if (process == null)
                {
                    return -1;
                }
                if (!process.WaitForExit(10000))
                {
                    try
                    {
                        process.Kill();
                    }
                    catch
                    {
                    }
                    return -1;
                }
                process.StandardOutput.ReadToEnd();
                process.StandardError.ReadToEnd();
                return process.ExitCode;
            }
        }

        private static void DeleteTask(string taskName)
        {
            RunSchtasks("/Delete /TN \"" + taskName + "\" /F");
        }

        private static void TryDelete(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch
            {
            }
        }
    }

    internal sealed class ScheduleResult
    {
        public ScheduleResult(int scheduledCount, int totalCount)
        {
            ScheduledCount = scheduledCount;
            TotalCount = totalCount;
        }

        public int ScheduledCount { get; private set; }

        public int TotalCount { get; private set; }
    }
}

