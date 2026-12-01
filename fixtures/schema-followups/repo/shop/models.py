from django.db import models


class Part(models.Model):
    name = models.CharField(max_length=20)
    gizmo = models.ForeignKey("Gizmo", on_delete=models.CASCADE)
    sku = models.CharField(max_length=5, db_column="part_sku")
    tags = models.ManyToManyField("Tag")

    class Meta:
        db_table = "parts"
