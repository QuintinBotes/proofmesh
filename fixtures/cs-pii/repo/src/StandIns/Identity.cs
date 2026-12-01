// Minimal stand-ins for the ASP.NET Core Identity attributes that mark personal data, so the fixture needs no package.
using System;

namespace Microsoft.AspNetCore.Identity
{
    [AttributeUsage(AttributeTargets.Property)]
    public class PersonalDataAttribute : Attribute { }

    [AttributeUsage(AttributeTargets.Property)]
    public class ProtectedPersonalDataAttribute : PersonalDataAttribute { }
}
