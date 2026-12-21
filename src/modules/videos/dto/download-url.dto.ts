import { ApiProperty } from '@nestjs/swagger';

export class DownloadUrlResponseDto {
  @ApiProperty({
    description: 'URL S3 prefirmada accesible desde la red interna de Docker',
    example:
      'http://garage:3900/videos/<contentId>/video.mp4?X-Amz-Signature=…',
  })
  url: string;

  @ApiProperty({ example: 3600 })
  expiresIn: number;

  @ApiProperty({ example: 'video/mp4' })
  contentType: string;

  @ApiProperty({ example: 524288000 })
  sizeBytes: number;
}
