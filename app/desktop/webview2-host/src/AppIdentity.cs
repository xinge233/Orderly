using System;
using System.Runtime.InteropServices;

namespace Orderly.Desktop
{
    internal static class AppIdentity
    {
        public const string ApplicationUserModelId = "Orderly.Desktop.Local";

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        public static void Apply()
        {
            try
            {
                SetCurrentProcessExplicitAppUserModelID(ApplicationUserModelId);
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
        }
    }
}

