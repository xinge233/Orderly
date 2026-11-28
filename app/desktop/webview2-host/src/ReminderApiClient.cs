using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading.Tasks;

namespace Orderly.Desktop
{
    internal sealed class ReminderApiClient
    {
        private static readonly HttpClient Client = CreateClient();

        public async Task<List<ReminderNotification>> GetNotificationsAsync(Uri baseUri, long after)
        {
            Uri target = new Uri(
                baseUri,
                "api/system/reminders/notifications?after=" + after.ToString()
            );
            using (HttpResponseMessage response = await Client.GetAsync(target))
            {
                EnsureSuccess(response);
                using (Stream stream = await response.Content.ReadAsStreamAsync())
                {
                    ReminderNotificationBatch batch = ReadJson<ReminderNotificationBatch>(stream);
                    return batch == null || batch.Items == null
                        ? new List<ReminderNotification>()
                        : batch.Items;
                }
            }
        }

        public async Task AcknowledgeAsync(Uri baseUri, long sequence, string status)
        {
            ReminderAckRequest request = new ReminderAckRequest();
            request.Sequence = sequence;
            request.Status = status;
            using (StringContent content = new StringContent(
                SerializeJson(request),
                Encoding.UTF8,
                "application/json"
            ))
            using (HttpResponseMessage response = await Client.PostAsync(
                new Uri(baseUri, "api/system/reminders/ack"),
                content
            ))
            {
                EnsureSuccess(response);
            }
        }

        public async Task<PendingReminderBatch> GetPendingAsync(Uri baseUri)
        {
            Uri target = new Uri(baseUri, "api/system/reminders/pending");
            using (HttpResponseMessage response = await Client.GetAsync(target))
            {
                EnsureSuccess(response);
                using (Stream stream = await response.Content.ReadAsStreamAsync())
                {
                    PendingReminderBatch batch = ReadJson<PendingReminderBatch>(stream);
                    if (batch == null || batch.Items == null)
                    {
                        return new PendingReminderBatch();
                    }
                    return batch;
                }
            }
        }

        private static string SerializeJson<T>(T value) where T : class
        {
            DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(T));
            using (MemoryStream stream = new MemoryStream())
            {
                serializer.WriteObject(stream, value);
                return Encoding.UTF8.GetString(stream.ToArray());
            }
        }

        private static T ReadJson<T>(Stream stream) where T : class
        {
            DataContractJsonSerializer serializer = new DataContractJsonSerializer(typeof(T));
            return serializer.ReadObject(stream) as T;
        }

        private static void EnsureSuccess(HttpResponseMessage response)
        {
            if (!response.IsSuccessStatusCode)
            {
                throw new InvalidOperationException(
                    "提醒接口返回 HTTP " + ((int)response.StatusCode).ToString()
                );
            }
        }

        private static HttpClient CreateClient()
        {
            HttpClient client = new HttpClient();
            client.Timeout = TimeSpan.FromSeconds(5);
            return client;
        }
    }

    [DataContract]
    internal sealed class ReminderNotificationBatch
    {
        [DataMember(Name = "items")]
        public List<ReminderNotification> Items { get; set; }
    }

    [DataContract]
    internal sealed class ReminderNotification
    {
        [DataMember(Name = "seq")]
        public long Sequence { get; set; }

        [DataMember(Name = "moduleId")]
        public string ModuleId { get; set; }

        [DataMember(Name = "reminderId")]
        public string ReminderId { get; set; }

        [DataMember(Name = "title")]
        public string Title { get; set; }

        [DataMember(Name = "remindAt")]
        public string RemindAt { get; set; }

        [DataMember(Name = "firedAt")]
        public string FiredAt { get; set; }
    }

    [DataContract]
    internal sealed class ReminderAckRequest
    {
        [DataMember(Name = "seq")]
        public long Sequence { get; set; }

        [DataMember(Name = "status")]
        public string Status { get; set; }
    }

    [DataContract]
    internal sealed class PendingReminderBatch
    {
        [DataMember(Name = "items")]
        public List<PendingReminder> Items { get; set; }

        [DataMember(Name = "totalCount")]
        public int TotalCount { get; set; }
    }

    [DataContract]
    internal sealed class PendingReminder
    {
        [DataMember(Name = "moduleId")]
        public string ModuleId { get; set; }

        [DataMember(Name = "reminderId")]
        public string ReminderId { get; set; }

        [DataMember(Name = "title")]
        public string Title { get; set; }

        [DataMember(Name = "remindAt")]
        public string RemindAt { get; set; }
    }
}

