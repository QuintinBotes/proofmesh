using System;
using Microsoft.EntityFrameworkCore.Migrations;

namespace Billing.Migrations
{
    [Migration("20240201000000_AddInvoiceDue")]
    public partial class AddInvoiceDue : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTime>(
                name: "DueDate",
                table: "Invoices",
                type: "datetime2",
                nullable: true);

            migrationBuilder.AlterColumn<string>(
                name: "Number",
                table: "Invoices",
                type: "nvarchar(32)",
                nullable: false);
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "DueDate", table: "Invoices");
        }
    }
}
