using System;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Threading.Tasks;

namespace Orderly.Desktop
{
    internal enum ShutdownRequestResult
    {
        Accepted,
        ExecutionInProgress,
        Disabled,
        Rejected,
        NoListener,
        Unavailable
    }

    internal static class ShutdownClient
    {
        private static readonly HttpClient Client = CreateClient();

        public static Task<ShutdownRequestResult> RequestAsync(Uri baseUri)
        {
            return SendAsync(baseUri, false);
        }

        public static Task<ShutdownRequestResult> CheckReadinessAsync(Uri baseUri)
        {
            return SendAsync(baseUri, true);
        }

        [DataContract]
        private sealed class ErrorBody
        {
            [DataMember(Name = "code")]
            public string Code { get; set; }
        }

        public static string UserMessage(ShutdownRequestResult result)
        {
            if (result == ShutdownRequestResult.ExecutionInProgress) return "仍有任务正在执行，完成后再退出。";
            if (result == ShutdownRequestResult.Disabled) return "当前实例不允许通过界面退出。";
            if (result == ShutdownRequestResult.Unavailable) return "未能联系到本地服务，无法确认安全退出。";
            return "归序未能确认安全退出，请稍后重试。";
        }

        private static async Task<ShutdownRequestResult> SendAsync(Uri baseUri, bool probe)
        {
            try
            {
                using (HttpRequestMessage request = new HttpRequestMessage(
                    probe ? HttpMethod.Get : HttpMethod.Post,
                    new Uri(baseUri, probe ? "api/system/shutdown/readiness" : "api/system/shutdown")
                ))
                {
                    if (!probe) request.Headers.Add("X-Orderly-Action", "shutdown");
                    using (HttpResponseMessage response = await Client.SendAsync(request))
                    {
                        // Older hosts lack readiness; their final POST still enforces the guard.
                        if ((probe && (response.StatusCode == HttpStatusCode.NoContent
                                || response.StatusCode == HttpStatusCode.NotFound))
                            || (!probe && (response.StatusCode == HttpStatusCode.Accepted
                                || response.StatusCode == HttpStatusCode.OK)))
                        {
                            return ShutdownRequestResult.Accepted;
                        }
                        if (response.StatusCode == HttpStatusCode.Conflict)
                        {
                            try
                            {
                                using (var stream = await response.Content.ReadAsStreamAsync())
                                {
                                    var error = (ErrorBody)new DataContractJsonSerializer(typeof(ErrorBody)).ReadObject(stream);
                                    if (error != null && error.Code == "HOST_EXECUTION_IN_PROGRESS")
                                        return ShutdownRequestResult.ExecutionInProgress;
                                    if (error != null && error.Code == "HOST_SHUTDOWN_DISABLED")
                                        return ShutdownRequestResult.Disabled;
                                }
                            }
                            catch (SerializationException) { }
                            return ShutdownRequestResult.Rejected;
                        }
                        return ShutdownRequestResult.Rejected;
                    }
                }
            }
            catch (HttpRequestException exception)
            {
                for (Exception cause = exception; cause != null; cause = cause.InnerException)
                {
                    SocketException socket = cause as SocketException;
                    if (socket != null && socket.SocketErrorCode == SocketError.ConnectionRefused)
                        return ShutdownRequestResult.NoListener;
                }
                return ShutdownRequestResult.Unavailable;
            }
            catch (TaskCanceledException)
            {
                return ShutdownRequestResult.Unavailable;
            }
        }

        public static async Task<bool> IsAliveAsync(Uri baseUri)
        {
            try
            {
                using (HttpResponseMessage response = await Client.GetAsync(
                    new Uri(baseUri, "api/health/live")
                ))
                {
                    return response.IsSuccessStatusCode;
                }
            }
            catch (HttpRequestException)
            {
                return false;
            }
            catch (TaskCanceledException)
            {
                return false;
            }
        }

        private static HttpClient CreateClient()
        {
            HttpClient client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false });
            client.Timeout = TimeSpan.FromSeconds(5);
            return client;
        }
    }
}
