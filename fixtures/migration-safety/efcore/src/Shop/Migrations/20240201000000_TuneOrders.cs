using Microsoft.EntityFrameworkCore.Migrations;

namespace Shop.Migrations
{
    [Migration("20240201000000_TuneOrders")]
    public partial class TuneOrders : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateIndex(
                name: "IX_Orders_Code",
                table: "Orders",
                column: "Code");

            migrationBuilder.CreateIndex(
                name: "IX_Orders_Id_Sku",
                table: "Orders",
                columns: new[] { "Id", "Sku" })
                .Annotation("SqlServer:Online", true);

            migrationBuilder.CreateIndex(
                name: "IX_Orders_Sku_Code",
                table: "Orders",
                columns: new[] { "Sku", "Code" })
                .Annotation("Npgsql:CreatedConcurrently", true);

            migrationBuilder.CreateIndex(
                name: "IX_Orders_Code_Sku",
                table: "Orders",
                columns: new[] { "Code", "Sku" })
                .Annotation("SqlServer:Online", false);

            migrationBuilder.AddColumn<string>(
                name: "Barcode",
                table: "Orders",
                type: "nvarchar(40)",
                nullable: false);

            migrationBuilder.AddColumn<string>(
                name: "Region",
                table: "Orders",
                type: "nvarchar(8)",
                nullable: false,
                defaultValue: "EU");

            migrationBuilder.AddColumn<int>(
                name: "Priority",
                table: "Orders",
                type: "int",
                nullable: false,
                defaultValueSql: "0");

            migrationBuilder.AddColumn<int>(
                name: "Ticket",
                table: "Orders",
                type: "int",
                nullable: false)
                .Annotation("SqlServer:Identity", "1, 1");

            migrationBuilder.AddColumn<string>(
                name: "Note",
                table: "Orders",
                type: "nvarchar(max)",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "Memo",
                table: "Orders",
                type: "nvarchar(max)",
                nullable: false,
                defaultValue: null);
        }
    }
}
