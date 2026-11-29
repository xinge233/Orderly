using System;
using System.Globalization;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;

namespace Orderly.Desktop
{
    [DataContract]
    internal sealed class ScheduledNotificationPayload
    {
        [DataMember(Name = "moduleId")]
        public string ModuleId { get; set; }

        [DataMember(Name = "reminderId")]
        public string ReminderId { get; set; }

        [DataMember(Name = "title")]
        public string Title { get; set; }

        [DataMember(Name = "remindAt")]
        public string RemindAt { get; set; }

        public static void Write(string path, ScheduledNotificationPayload payload)
        {
            DataContractJsonSerializer serializer =
                new DataContractJsonSerializer(typeof(ScheduledNotificationPayload));
            using (FileStream stream = File.Create(path))
            {
                serializer.WriteObject(stream, payload);
            }
        }

        public static ScheduledNotificationPayload Read(string path)
        {
            DataContractJsonSerializer serializer =
                new DataContractJsonSerializer(typeof(ScheduledNotificationPayload));
            using (FileStream stream = File.OpenRead(path))
            {
                ScheduledNotificationPayload payload =
                    serializer.ReadObject(stream) as ScheduledNotificationPayload;
                if (payload == null || String.IsNullOrWhiteSpace(payload.Title))
                {
                    throw new InvalidDataException("提醒载荷无效");
                }
                return payload;
            }
        }

        public string BuildMessage()
        {
            DateTimeOffset remindAt = DateTimeOffset.MinValue;
            if (DateTimeOffset.TryParse(
                RemindAt,
                CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind,
                out remindAt
            ))
            {
                return "日程提醒 · " + remindAt.ToLocalTime().ToString(
                    "yyyy-MM-dd HH:mm:ss",
                    CultureInfo.CurrentCulture
                );
            }
            return "日程提醒已到点";
        }
    }
}
