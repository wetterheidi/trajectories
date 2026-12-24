// Zugriff auf Open-Meteos S3-Bucket: liegt in meteokit (auch dronecast nutzt
// ihn). Hier wird nur der OM-Leser angemeldet, den die App mitbringt.
import { configureS3 } from "meteokit/s3source";

configureS3({ loadReader: () => import("@openmeteo/file-reader") });

export * from "meteokit/s3source";
